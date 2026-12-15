// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwvk linear-tiling images (vk/PROTOCOL.md, Amendments, "Linear-tiling
// images"), the way UE 5.0 reads a CPU-readback texture back: copy an
// optimal image into a linear one, wait, map its memory and read the texels
// at vkGetImageSubresourceLayout's row pitch. Then the other way: write the
// mapped texels, copy the linear image out to a buffer and check it.
// Exit 0 on success.
#include "vk-common.h"

#define W 7
#define H 5

static uint32_t texel(uint32_t seed, uint32_t x, uint32_t y) { return (seed + x) | (16 * y + 1) << 8 | (x * y + 2) << 16 | (255 - seed) << 24; }

int main(void)
{
	struct ctx c;
	ctx_init(&c, "vk-linear");
	const VkFormat fmt = VK_FORMAT_R8G8B8A8_UINT;
	VkFormatProperties fp;
	vkGetPhysicalDeviceFormatProperties(c.pd, fmt, &fp);
	VkImageFormatProperties ifp;
	VkResult ir = vkGetPhysicalDeviceImageFormatProperties(c.pd, fmt, VK_IMAGE_TYPE_2D, VK_IMAGE_TILING_LINEAR,
		VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT, 0, &ifp);
	VkImageFormatProperties ifp3;
	VkResult ir3 = vkGetPhysicalDeviceImageFormatProperties(c.pd, fmt, VK_IMAGE_TYPE_2D, VK_IMAGE_TILING_LINEAR,
		VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT, 0, &ifp3);
	int bad = 0;
	int caps = (fp.linearTilingFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT) && (fp.linearTilingFeatures & VK_FORMAT_FEATURE_TRANSFER_DST_BIT) &&
		   !(fp.linearTilingFeatures & VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT) && ir == VK_SUCCESS && ifp.maxMipLevels == 1 &&
		   ifp.maxArrayLayers == 1 && ifp.sampleCounts == VK_SAMPLE_COUNT_1_BIT && ir3 == VK_ERROR_FORMAT_NOT_SUPPORTED;
	printf("  linear features %#x, image format properties %d (mips %u, layers %u), as a colour attachment %d: %s\n", fp.linearTilingFeatures, ir,
	       ifp.maxMipLevels, ifp.maxArrayLayers, ir3, caps ? "ok" : "WRONG");
	bad += !caps;
	if (!caps) {
		printf("vk-linear: FAIL\n");
		return 1;
	}

	/* the source: an optimal image filled from a buffer */
	VkBuffer up;
	VkDeviceMemory upm;
	host_buffer(&c, W * H * 4, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, &up, &upm);
	uint32_t *u;
	CHECK(vkMapMemory(c.dev, upm, 0, VK_WHOLE_SIZE, 0, (void **)&u));
	for (uint32_t y = 0; y < H; y++)
		for (uint32_t x = 0; x < W; x++)
			u[y * W + x] = texel(10, x, y);
	VkImageCreateInfo ici = {.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = fmt, .extent = {W, H, 1},
		.mipLevels = 1, .arrayLayers = 1, .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_OPTIMAL,
		.usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT};
	VkImage src;
	CHECK(vkCreateImage(c.dev, &ici, NULL, &src));
	VkMemoryRequirements req;
	vkGetImageMemoryRequirements(c.dev, src, &req);
	VkMemoryAllocateInfo ai = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
		.memoryTypeIndex = mem_type(&c, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)};
	VkDeviceMemory srcm;
	CHECK(vkAllocateMemory(c.dev, &ai, NULL, &srcm));
	CHECK(vkBindImageMemory(c.dev, src, srcm, 0));

	/* the linear image, in host-visible memory at a nonzero offset */
	ici.tiling = VK_IMAGE_TILING_LINEAR;
	ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
	VkImage lin;
	CHECK(vkCreateImage(c.dev, &ici, NULL, &lin));
	vkGetImageMemoryRequirements(c.dev, lin, &req);
	VkSubresourceLayout lay;
	VkImageSubresource sr = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0};
	vkGetImageSubresourceLayout(c.dev, lin, &sr, &lay);
	int lok = lay.rowPitch >= W * 4 && lay.size >= lay.rowPitch * (H - 1) + W * 4 && req.size >= lay.offset + lay.size;
	printf("  row pitch %llu, size %llu, memory %llu: %s\n", (unsigned long long)lay.rowPitch, (unsigned long long)lay.size,
	       (unsigned long long)req.size, lok ? "ok" : "WRONG");
	bad += !lok;
	VkDeviceSize base = (req.alignment > 256 ? req.alignment : 256);
	ai.allocationSize = base + req.size;
	ai.memoryTypeIndex = mem_type(&c, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
	VkDeviceMemory linm;
	CHECK(vkAllocateMemory(c.dev, &ai, NULL, &linm));
	CHECK(vkBindImageMemory(c.dev, lin, linm, base));

	VkCommandPool pool;
	VkCommandBuffer cb = begin_cmds(&c, &pool);
	VkBufferImageCopy whole = {.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, .imageExtent = {W, H, 1}};
	vkCmdCopyBufferToImage(cb, up, src, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &whole);
	VkImageCopy all = {.srcSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, .dstSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1},
		.extent = {W, H, 1}};
	vkCmdCopyImage(cb, src, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, lin, VK_IMAGE_LAYOUT_GENERAL, 1, &all);
	submit_wait(&c, cb);

	/* read back as UE does: map, then rows at the pitch */
	uint8_t *p;
	CHECK(vkMapMemory(c.dev, linm, base, VK_WHOLE_SIZE, 0, (void **)&p));
	int wrong = 0;
	for (uint32_t y = 0; y < H; y++)
		for (uint32_t x = 0; x < W; x++) {
			uint32_t v;
			memcpy(&v, p + lay.offset + y * lay.rowPitch + x * 4, 4);
			if (v != texel(10, x, y) && wrong++ < 4)
				printf("  texel (%u,%u) %08x, want %08x\n", x, y, v, texel(10, x, y));
		}
	printf("  a copy into the linear image, mapped and read at the row pitch: %s\n", wrong ? "WRONG" : "ok");
	bad += !!wrong;

	/* the CPU writes the texels (coherent memory, still mapped); a copy out of the image sees them */
	for (uint32_t y = 0; y < H; y++)
		for (uint32_t x = 0; x < W; x++) {
			uint32_t v = texel(40, x, y);
			memcpy(p + lay.offset + y * lay.rowPitch + x * 4, &v, 4);
		}
	CHECK(vkResetCommandPool(c.dev, pool, 0));
	VkCommandBufferBeginInfo bi = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
	CHECK(vkBeginCommandBuffer(cb, &bi));
	vkCmdCopyImageToBuffer(cb, lin, VK_IMAGE_LAYOUT_GENERAL, up, 1, &whole);
	submit_wait(&c, cb);
	wrong = 0;
	for (uint32_t i = 0; i < W * H; i++)
		if (u[i] != texel(40, i % W, i / W) && wrong++ < 4)
			printf("  texel %u %08x, want %08x\n", i, u[i], texel(40, i % W, i / W));
	printf("  texels the CPU wrote, copied out of the linear image: %s\n", wrong ? "WRONG" : "ok");
	bad += !!wrong;

	vkUnmapMemory(c.dev, linm);
	vkUnmapMemory(c.dev, upm);
	vkDestroyCommandPool(c.dev, pool, NULL);
	vkDestroyImage(c.dev, lin, NULL);
	vkDestroyImage(c.dev, src, NULL);
	vkDestroyBuffer(c.dev, up, NULL);
	vkFreeMemory(c.dev, linm, NULL);
	vkFreeMemory(c.dev, srcm, NULL);
	vkFreeMemory(c.dev, upm, NULL);
	vkDestroyDevice(c.dev, NULL);
	vkDestroyInstance(c.inst, NULL);
	printf("vk-linear: %s\n", bad ? "FAIL" : "ok");
	return bad ? 1 : 0;
}
