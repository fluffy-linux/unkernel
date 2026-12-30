// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwvk test of VK_EXT_map_memory_placed and VK_KHR_map_memory2, as Wine
// uses them to put the Vulkan memory of 32-bit programs below 4 GiB:
// (1) memory mapped over an address range the program reserved holds what
// the CPU writes there for the GPU, and shows what the GPU wrote; the page
// after it is left alone. (2) VK_MEMORY_UNMAP_RESERVE_BIT_EXT leaves the
// range taken and inaccessible. (3) The contents are still there in an
// ordinary mapping, and in a second placed one. (4) A placed mapping
// leaves with vkFreeMemory. Exit 0 when all is as expected.
#include <errno.h>
#include <sys/mman.h>
#include <unistd.h>

#include "vk-common.h"

static int fails;
static void expect(const char *what, int ok)
{
	printf("vk-map: %s: %s\n", what, ok ? "ok" : "FAIL");
	if (!ok)
		fails++;
}

static struct ctx c;
static void copy(VkBuffer src, VkBuffer dst, VkDeviceSize n)
{
	VkCommandPool pool;
	VkCommandBuffer cb = begin_cmds(&c, &pool);
	VkBufferCopy r = {.size = n};
	vkCmdCopyBuffer(cb, src, dst, 1, &r);
	submit_wait(&c, cb);
	vkDestroyCommandPool(c.dev, pool, NULL);
}

/* the range is free: a mapping that may replace nothing succeeds */
static int unused(void *at, size_t n)
{
	void *p = mmap(at, n, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
	if (p == MAP_FAILED)
		return 0;
	munmap(p, n);
	return 1;
}

int main(void)
{
	VkPhysicalDeviceMapMemoryPlacedFeaturesEXT want = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAP_MEMORY_PLACED_FEATURES_EXT,
		.memoryMapPlaced = VK_TRUE, .memoryUnmapReserve = VK_TRUE};
	ctx_init_api(&c, "vk-map", VK_API_VERSION_1_2, &want);
	VkPhysicalDeviceMapMemoryPlacedFeaturesEXT has = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAP_MEMORY_PLACED_FEATURES_EXT};
	VkPhysicalDeviceFeatures2 f2 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &has};
	VkPhysicalDeviceMapMemoryPlacedPropertiesEXT mp = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAP_MEMORY_PLACED_PROPERTIES_EXT};
	VkPhysicalDeviceProperties2 p2 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &mp};
	vkGetPhysicalDeviceFeatures2(c.pd, &f2);
	vkGetPhysicalDeviceProperties2(c.pd, &p2);
	size_t page = (size_t)sysconf(_SC_PAGESIZE);
	expect("the features and the alignment", has.memoryMapPlaced && has.memoryUnmapReserve && !has.memoryMapRangePlaced &&
		mp.minPlacedMemoryMapAlignment == page);
	PFN_vkMapMemory2KHR map2 = (PFN_vkMapMemory2KHR)vkGetDeviceProcAddr(c.dev, "vkMapMemory2KHR");
	PFN_vkUnmapMemory2KHR unmap2 = (PFN_vkUnmapMemory2KHR)vkGetDeviceProcAddr(c.dev, "vkUnmapMemory2KHR");
	if (!map2 || !unmap2)
		return printf("vk-map: no vkMapMemory2KHR: FAIL\n"), 1;

	/* a size that is no whole number of pages, whose padded end (the ICD's
	 * extra word) falls on the next page */
	const size_t n = 3 * page - 4, pages = 3 * page;
	VkBuffer a, b;
	VkDeviceMemory ma, mb;
	VkBufferCreateInfo bci = {.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = n, .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT};
	CHECK(vkCreateBuffer(c.dev, &bci, NULL, &a));
	VkMemoryRequirements req;
	vkGetBufferMemoryRequirements(c.dev, a, &req);
	VkMemoryAllocateInfo ai = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
		.memoryTypeIndex = mem_type(&c, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT)};
	CHECK(vkAllocateMemory(c.dev, &ai, NULL, &ma));
	CHECK(vkBindBufferMemory(c.dev, a, ma, 0));
	host_buffer(&c, n, bci.usage, &b, &mb);

	/* below 4 GiB, with a page after it that must survive */
	uint8_t *at = mmap((void *)0x30000000, pages + page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (at == MAP_FAILED)
		return perror("mmap"), 1;
	memset(at, 0xa5, pages + page);
	VkMemoryMapPlacedInfoEXT pi = {.sType = VK_STRUCTURE_TYPE_MEMORY_MAP_PLACED_INFO_EXT, .pPlacedAddress = at};
	VkMemoryMapInfo mi = {.sType = VK_STRUCTURE_TYPE_MEMORY_MAP_INFO, .pNext = &pi, .flags = VK_MEMORY_MAP_PLACED_BIT_EXT, .memory = ma, .size = VK_WHOLE_SIZE};
	uint32_t *p = NULL, *q;
	CHECK(map2(c.dev, &mi, (void **)&p));
	printf("vk-map: placed at %p, mapped at %p\n", (void *)at, (void *)p);
	expect("the mapping is where asked", (uint8_t *)p == at);
	expect("new memory reads 0 there, the page after is untouched", !p[0] && !p[n / 4 - 1] && at[pages] == 0xa5);
	for (size_t i = 0; i < n / 4; i++)
		p[i] = 0x10000 + (uint32_t)i;
	copy(a, b, n);
	CHECK(vkMapMemory(c.dev, mb, 0, VK_WHOLE_SIZE, 0, (void **)&q));
	size_t bad = 0;
	for (size_t i = 0; i < n / 4; i++)
		bad += q[i] != 0x10000 + i;
	expect("(1) the GPU reads what the CPU wrote", !bad);
	for (size_t i = 0; i < n / 4; i++)
		q[i] = 0x20000 + (uint32_t)i;
	copy(b, a, n);
	for (size_t i = 0; i < n / 4; i++)
		bad += p[i] != 0x20000 + i;
	expect("(1) the CPU reads what the GPU wrote", !bad);
	p[5] = 0x55555; /* sent by the unmap */

	VkMemoryUnmapInfo ui = {.sType = VK_STRUCTURE_TYPE_MEMORY_UNMAP_INFO, .flags = VK_MEMORY_UNMAP_RESERVE_BIT_EXT, .memory = ma};
	CHECK(unmap2(c.dev, &ui));
	int fd[2];
	if (pipe(fd))
		return perror("pipe"), 1;
	int inaccessible = write(fd[1], at, 1) < 0 && errno == EFAULT;
	expect("(2) reserved: the range stays taken, without access", !unused(at, page) && inaccessible && at[pages] == 0xa5);

	CHECK(vkMapMemory(c.dev, ma, 0, VK_WHOLE_SIZE, 0, (void **)&p));
	expect("(3) an ordinary mapping has the contents", (uint8_t *)p != at && p[5] == 0x55555 && p[6] == 0x20006 && p[n / 4 - 1] == 0x20000 + n / 4 - 1);
	vkUnmapMemory(c.dev, ma);
	CHECK(map2(c.dev, &mi, (void **)&p));
	expect("(3) and a second placed one", (uint8_t *)p == at && p[5] == 0x55555 && p[6] == 0x20006);
	copy(a, b, n);
	expect("(3) the GPU too", q[5] == 0x55555 && q[6] == 0x20006);
	vkDestroyBuffer(c.dev, a, NULL);
	vkFreeMemory(c.dev, ma, NULL);
	expect("(4) vkFreeMemory unmaps it", unused(at, pages) && at[pages] == 0xa5);
	vkDestroyDevice(c.dev, NULL);
	vkDestroyInstance(c.inst, NULL);
	printf("vk-map: %s\n", fails ? "FAIL" : "ok");
	return !!fails;
}
