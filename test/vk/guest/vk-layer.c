// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwvk layered rendering with Vulkan 1.2's shaderOutputLayer (UE 5.0's
// point-light shadows): the vertex stage picks the layer of a framebuffer
// of 4, the fragment stage reads it. Also what the ICD lists for it, and
// the features of the sRGB formats kept as RGBA8 (R8_SRGB, R8G8_SRGB) and
// the sample counts of 16-bit UNORM.
// Exit 0 on success.
#include "vk-common.h"

#include "layer_frag.h"
#include "layer_vert.h"

#define W 16
#define H 16
#define N 4

int main(void)
{
	struct ctx c;
	VkPhysicalDeviceVulkan12Features f12 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, .shaderOutputLayer = VK_TRUE};
	ctx_init_api(&c, "vk-layer", VK_API_VERSION_1_2, &f12);
	int bad = 0;

	VkExtensionProperties ext[256];
	uint32_t n = 256;
	CHECK(vkEnumerateDeviceExtensionProperties(c.pd, NULL, &n, ext));
	int listed = 0;
	for (uint32_t i = 0; i < n; i++)
		listed |= !strcmp(ext[i].extensionName, VK_EXT_SHADER_VIEWPORT_INDEX_LAYER_EXTENSION_NAME);
	VkPhysicalDeviceVulkan12Features has = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES};
	VkPhysicalDeviceFeatures2 f2 = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &has};
	vkGetPhysicalDeviceFeatures2(c.pd, &f2);
	VkPhysicalDeviceProperties p;
	vkGetPhysicalDeviceProperties(c.pd, &p);
	int ok = listed && has.shaderOutputLayer && p.limits.maxFramebufferLayers >= 256;
	printf("  VK_EXT_shader_viewport_index_layer %d, shaderOutputLayer %u, maxFramebufferLayers %u: %s\n", listed, has.shaderOutputLayer,
	       p.limits.maxFramebufferLayers, ok ? "ok" : "WRONG");
	bad += !ok;

	const VkFormat srgb[] = {VK_FORMAT_R8_SRGB, VK_FORMAT_R8G8_SRGB};
	for (int i = 0; i < 2; i++) {
		VkFormatProperties fp;
		vkGetPhysicalDeviceFormatProperties(c.pd, srgb[i], &fp);
		const VkFormatFeatureFlags want = VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT | VK_FORMAT_FEATURE_SAMPLED_IMAGE_FILTER_LINEAR_BIT |
						  VK_FORMAT_FEATURE_TRANSFER_DST_BIT | VK_FORMAT_FEATURE_TRANSFER_SRC_BIT;
		ok = (fp.optimalTilingFeatures & want) == want && !(fp.optimalTilingFeatures & VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT) && !fp.linearTilingFeatures;
		printf("  VkFormat %d: optimal features %#x, linear %#x: %s\n", srgb[i], fp.optimalTilingFeatures, fp.linearTilingFeatures, ok ? "ok" : "WRONG");
		bad += !ok;
	}

	/* 16-bit UNORM attachments (a GPU with texture-formats-tier1) have one sample, others 4 too */
	const VkFormat norm[] = {VK_FORMAT_R16_UNORM, VK_FORMAT_R16G16_UNORM, VK_FORMAT_R16G16B16A16_UNORM, VK_FORMAT_R8G8B8A8_UNORM};
	for (int i = 0; i < 4; i++) {
		VkImageFormatProperties ip;
		VkResult r = vkGetPhysicalDeviceImageFormatProperties(c.pd, norm[i], VK_IMAGE_TYPE_2D, VK_IMAGE_TILING_OPTIMAL,
			VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT, 0, &ip);
		if (r == VK_ERROR_FORMAT_NOT_SUPPORTED && i < 3) {
			printf("  VkFormat %d: not an attachment here\n", norm[i]);
			continue;
		}
		CHECK(r);
		ok = ip.sampleCounts == (i < 3 ? VK_SAMPLE_COUNT_1_BIT : VK_SAMPLE_COUNT_1_BIT | VK_SAMPLE_COUNT_4_BIT);
		VkImageCreateInfo ms4 = {.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = norm[i],
			.extent = {W, H, 1}, .mipLevels = 1, .arrayLayers = 1, .samples = VK_SAMPLE_COUNT_4_BIT, .usage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT};
		VkImage im4;
		r = vkCreateImage(c.dev, &ms4, NULL, &im4);
		ok &= r == (i < 3 ? VK_ERROR_FORMAT_NOT_SUPPORTED : VK_SUCCESS);
		if (r == VK_SUCCESS)
			vkDestroyImage(c.dev, im4, NULL);
		ms4.arrayLayers = 2; /* no multisampled array images at all */
		ok &= vkCreateImage(c.dev, &ms4, NULL, &im4) == VK_ERROR_FORMAT_NOT_SUPPORTED;
		printf("  VkFormat %d: sampleCounts %#x, vkCreateImage with 4 samples %d: %s\n", norm[i], ip.sampleCounts, r, ok ? "ok" : "WRONG");
		bad += !ok;
	}

	const VkFormat fmt = VK_FORMAT_R8G8B8A8_UNORM;
	VkImageCreateInfo ici = {.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = fmt,
		.extent = {W, H, 1}, .mipLevels = 1, .arrayLayers = N, .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_OPTIMAL,
		.usage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT};
	VkImage img;
	CHECK(vkCreateImage(c.dev, &ici, NULL, &img));
	VkMemoryRequirements req;
	vkGetImageMemoryRequirements(c.dev, img, &req);
	VkMemoryAllocateInfo mai = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
		.memoryTypeIndex = mem_type(&c, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)};
	VkDeviceMemory imem;
	CHECK(vkAllocateMemory(c.dev, &mai, NULL, &imem));
	CHECK(vkBindImageMemory(c.dev, img, imem, 0));
	VkImageViewCreateInfo vci = {.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = img, .viewType = VK_IMAGE_VIEW_TYPE_2D_ARRAY,
		.format = fmt, .subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, N}};
	VkImageView view;
	CHECK(vkCreateImageView(c.dev, &vci, NULL, &view));

	VkAttachmentDescription att = {.format = fmt, .samples = VK_SAMPLE_COUNT_1_BIT, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
		.storeOp = VK_ATTACHMENT_STORE_OP_STORE, .stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE,
		.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE, .finalLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL};
	VkAttachmentReference ref = {0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL};
	VkSubpassDescription sp = {.colorAttachmentCount = 1, .pColorAttachments = &ref};
	VkSubpassDependency dep = {.srcSubpass = 0, .dstSubpass = VK_SUBPASS_EXTERNAL, .srcStageMask = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
		.dstStageMask = VK_PIPELINE_STAGE_TRANSFER_BIT, .srcAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT, .dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT};
	VkRenderPassCreateInfo rpci = {.sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO, .attachmentCount = 1, .pAttachments = &att,
		.subpassCount = 1, .pSubpasses = &sp, .dependencyCount = 1, .pDependencies = &dep};
	VkRenderPass rp;
	CHECK(vkCreateRenderPass(c.dev, &rpci, NULL, &rp));
	VkFramebufferCreateInfo fbci = {.sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO, .renderPass = rp, .attachmentCount = 1,
		.pAttachments = &view, .width = W, .height = H, .layers = N};
	VkFramebuffer fb;
	CHECK(vkCreateFramebuffer(c.dev, &fbci, NULL, &fb));

	VkPipelineLayoutCreateInfo plci = {.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO};
	VkPipelineLayout pl;
	CHECK(vkCreatePipelineLayout(c.dev, &plci, NULL, &pl));
	VkPipelineShaderStageCreateInfo stages[2] = {
		{.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT,
			.module = shader(&c, spv_layer_vert, sizeof(spv_layer_vert)), .pName = "main"},
		{.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT,
			.module = shader(&c, spv_layer_frag, sizeof(spv_layer_frag)), .pName = "main"},
	};
	VkPipelineVertexInputStateCreateInfo vi = {.sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO};
	VkPipelineInputAssemblyStateCreateInfo ia = {.sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO, .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST};
	VkViewport vp = {0, 0, W, H, 0, 1};
	VkRect2D sc = {{0, 0}, {W, H}};
	VkPipelineViewportStateCreateInfo vps = {.sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1, .pViewports = &vp, .scissorCount = 1, .pScissors = &sc};
	VkPipelineRasterizationStateCreateInfo rs = {.sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO, .lineWidth = 1};
	VkPipelineMultisampleStateCreateInfo ms = {.sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO, .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT};
	VkPipelineColorBlendAttachmentState cba = {.colorWriteMask = 0xf};
	VkPipelineColorBlendStateCreateInfo cb_state = {.sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO, .attachmentCount = 1, .pAttachments = &cba};
	VkGraphicsPipelineCreateInfo gp = {.sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .stageCount = 2, .pStages = stages,
		.pVertexInputState = &vi, .pInputAssemblyState = &ia, .pViewportState = &vps, .pRasterizationState = &rs, .pMultisampleState = &ms,
		.pColorBlendState = &cb_state, .layout = pl, .renderPass = rp};
	VkPipeline pipe;
	CHECK(vkCreateGraphicsPipelines(c.dev, VK_NULL_HANDLE, 1, &gp, NULL, &pipe));

	VkBuffer buf;
	VkDeviceMemory bmem;
	host_buffer(&c, W * H * 4 * N, VK_BUFFER_USAGE_TRANSFER_DST_BIT, &buf, &bmem);
	VkCommandPool pool;
	VkCommandBuffer cb = begin_cmds(&c, &pool);
	VkClearValue clear = {.color.float32 = {0, 0, 1, 1}};
	VkRenderPassBeginInfo rbi = {.sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO, .renderPass = rp, .framebuffer = fb,
		.renderArea = sc, .clearValueCount = 1, .pClearValues = &clear};
	vkCmdBeginRenderPass(cb, &rbi, VK_SUBPASS_CONTENTS_INLINE);
	vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe);
	vkCmdDraw(cb, 3, 2, 0, 0);
	vkCmdEndRenderPass(cb);
	VkBufferImageCopy whole = {.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, N}, .imageExtent = {W, H, 1}};
	vkCmdCopyImageToBuffer(cb, img, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, buf, 1, &whole);
	submit_wait(&c, cb);

	uint32_t *px;
	CHECK(vkMapMemory(c.dev, bmem, 0, VK_WHOLE_SIZE, 0, (void **)&px));
	for (uint32_t l = 0; l < N; l++) {
		/* instances 0 and 1 in layers 1 and 2, the others cleared only */
		const uint32_t want = l == 1 || l == 2 ? 0xff00ff00u | l : 0xffff0000u;
		int wrong = 0;
		for (uint32_t i = 0; i < W * H; i++)
			wrong += px[l * W * H + i] != want;
		printf("  layer %u: %08x, want %08x: %s\n", l, px[l * W * H], want, wrong ? "WRONG" : "ok");
		bad += !!wrong;
	}
	printf("vk-layer: %s\n", bad ? "FAIL" : "ok");
	return bad ? 1 : 0;
}
