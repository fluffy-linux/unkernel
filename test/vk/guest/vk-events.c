// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwvk event test: events set by command buffers reach vkGetEventStatus,
// as Unreal Engine 5.0 polls one for its occlusion query results (it
// waited forever when vkCmdSetEvent did nothing). (1) vkCmdSetEvent in a
// submit that writes no host-visible memory: the event reads SET without
// a fence wait. (2) vkCmdFillBuffer of mapped memory then vkCmdSetEvent:
// polling vkGetEventStatus alone turns SET, and the mapped memory then
// holds the fill. (3) vkCmdResetEvent of an event the host set reads
// RESET after its submit; set and reset in one command buffer leave it
// RESET, reset and set SET. (4) vkCmdSetEvent in a secondary command
// buffer that records nothing else. (5) vkSetEvent / vkResetEvent on the
// host. Exit 0 when every result is as expected.
#include <time.h>

#include "vk-common.h"

static int fails;
static struct ctx c;
static VkCommandPool pool;

static void expect(const char *what, int ok)
{
	printf("vk-events: %s: %s\n", what, ok ? "ok" : "FAIL");
	if (!ok)
		fails++;
}

static int64_t now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* polls vkGetEventStatus (no other call) for up to ms: the last status */
static VkResult poll_event(VkEvent e, VkResult want, int ms)
{
	int64_t end = now_ms() + ms;
	VkResult r;
	do {
		r = vkGetEventStatus(c.dev, e);
		if (r == want || r < 0)
			return r;
		struct timespec ts = {0, 1000000};
		nanosleep(&ts, NULL);
	} while (now_ms() < end);
	return r;
}

static VkCommandBuffer cmds(VkCommandBufferLevel level)
{
	VkCommandBufferAllocateInfo ai = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = pool, .level = level,
		.commandBufferCount = 1};
	VkCommandBuffer cb;
	CHECK(vkAllocateCommandBuffers(c.dev, &ai, &cb));
	VkCommandBufferInheritanceInfo inh = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO};
	VkCommandBufferBeginInfo bi = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .pInheritanceInfo = &inh};
	CHECK(vkBeginCommandBuffer(cb, &bi));
	return cb;
}

static void submit(VkCommandBuffer cb)
{
	CHECK(vkEndCommandBuffer(cb));
	VkSubmitInfo si = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb};
	CHECK(vkQueueSubmit(c.queue, 1, &si, VK_NULL_HANDLE));
}

static VkEvent event(void)
{
	VkEventCreateInfo ci = {.sType = VK_STRUCTURE_TYPE_EVENT_CREATE_INFO};
	VkEvent e;
	CHECK(vkCreateEvent(c.dev, &ci, NULL, &e));
	return e;
}

int main(void)
{
	ctx_init(&c, "vk-events");
	VkCommandPoolCreateInfo pci = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = 0};
	CHECK(vkCreateCommandPool(c.dev, &pci, NULL, &pool));
	const VkPipelineStageFlags all = VK_PIPELINE_STAGE_ALL_COMMANDS_BIT;

	/* (1) set by a submit that writes nothing the app can map */
	VkEvent e1 = event();
	expect("a new event is reset", vkGetEventStatus(c.dev, e1) == VK_EVENT_RESET);
	VkCommandBuffer cb = cmds(VK_COMMAND_BUFFER_LEVEL_PRIMARY);
	vkCmdSetEvent(cb, e1, all);
	submit(cb);
	VkResult r = poll_event(e1, VK_EVENT_SET, 5000);
	printf("vk-events: (1) status %d\n", r);
	expect("vkCmdSetEvent: the event reads SET (no fence wait)", r == VK_EVENT_SET);

	/* (2) a fill of mapped memory, then the event: set at the reply, and the fill read back */
	VkBuffer buf;
	VkDeviceMemory mem;
	host_buffer(&c, 4096, VK_BUFFER_USAGE_TRANSFER_DST_BIT, &buf, &mem);
	uint32_t *map;
	CHECK(vkMapMemory(c.dev, mem, 0, VK_WHOLE_SIZE, 0, (void **)&map));
	memset(map, 0, 4096);
	VkEvent e2 = event();
	cb = cmds(VK_COMMAND_BUFFER_LEVEL_PRIMARY);
	vkCmdFillBuffer(cb, buf, 0, 4096, 0x5eed1234u);
	vkCmdSetEvent(cb, e2, all);
	submit(cb);
	r = poll_event(e2, VK_EVENT_SET, 5000);
	int filled = 1;
	for (int i = 0; i < 1024; i++)
		filled &= map[i] == 0x5eed1234u;
	printf("vk-events: (2) status %d, word 0 0x%08x, word 1023 0x%08x\n", r, map[0], map[1023]);
	expect("vkCmdSetEvent after a fill of mapped memory: SET, and the fill is there", r == VK_EVENT_SET && filled);

	/* (3) reset by a command buffer; set+reset and reset+set in one */
	VkEvent e3 = event();
	CHECK(vkSetEvent(c.dev, e3));
	expect("vkSetEvent: SET", vkGetEventStatus(c.dev, e3) == VK_EVENT_SET);
	cb = cmds(VK_COMMAND_BUFFER_LEVEL_PRIMARY);
	vkCmdResetEvent(cb, e3, all);
	submit(cb);
	r = poll_event(e3, VK_EVENT_RESET, 5000);
	expect("vkCmdResetEvent: RESET", r == VK_EVENT_RESET);
	VkEvent e4 = event(), e5 = event();
	cb = cmds(VK_COMMAND_BUFFER_LEVEL_PRIMARY);
	vkCmdSetEvent(cb, e4, all);
	vkCmdResetEvent(cb, e4, all);
	vkCmdResetEvent(cb, e5, all);
	vkCmdSetEvent(cb, e5, all);
	submit(cb);
	CHECK(vkQueueWaitIdle(c.queue));
	VkResult r4 = vkGetEventStatus(c.dev, e4), r5 = vkGetEventStatus(c.dev, e5);
	expect("set then reset: RESET; reset then set: SET", r4 == VK_EVENT_RESET && r5 == VK_EVENT_SET);

	/* (4) a secondary command buffer that only sets the event */
	VkEvent e6 = event();
	VkCommandBuffer sec = cmds(VK_COMMAND_BUFFER_LEVEL_SECONDARY);
	vkCmdSetEvent(sec, e6, all);
	CHECK(vkEndCommandBuffer(sec));
	cb = cmds(VK_COMMAND_BUFFER_LEVEL_PRIMARY);
	vkCmdExecuteCommands(cb, 1, &sec);
	submit(cb);
	r = poll_event(e6, VK_EVENT_SET, 5000);
	expect("vkCmdSetEvent in a secondary command buffer: SET", r == VK_EVENT_SET);

	/* (5) the host */
	CHECK(vkResetEvent(c.dev, e6));
	expect("vkResetEvent: RESET", vkGetEventStatus(c.dev, e6) == VK_EVENT_RESET);

	CHECK(vkQueueWaitIdle(c.queue));
	VkEvent all_ev[] = {e1, e2, e3, e4, e5, e6};
	for (size_t i = 0; i < sizeof all_ev / sizeof *all_ev; i++)
		vkDestroyEvent(c.dev, all_ev[i], NULL);
	vkUnmapMemory(c.dev, mem);
	vkDestroyBuffer(c.dev, buf, NULL);
	vkFreeMemory(c.dev, mem, NULL);
	vkDestroyCommandPool(c.dev, pool, NULL);
	vkDestroyDevice(c.dev, NULL);
	vkDestroyInstance(c.inst, NULL);
	printf("vk-events: %s\n", fails ? "FAIL" : "ok");
	return fails ? 1 : 0;
}
