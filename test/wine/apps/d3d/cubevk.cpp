// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on Vulkan 1.0 through vulkan-1.dll, for comparison with the
// Direct3D ones.
#include "../common/kwt.h"
#define VK_NO_PROTOTYPES
#define VK_USE_PLATFORM_WIN32_KHR
#include <vulkan/vulkan.h>
#include "cube_vert.h"
#include "cube_frag.h"
using namespace kwt;

#define VK(expr)                                                    \
    do {                                                            \
        VkResult r_ = (expr);                                       \
        if (r_ < 0) fail("%s: VkResult %d", #expr, int(r_));        \
    } while (0)

static PFN_vkGetInstanceProcAddr gipa;
static VkInstance instance;
static VkDevice dev;
#define F(n) static PFN_##n n;
#define INSTANCE_FUNCS(F) F(vkEnumeratePhysicalDevices) F(vkGetPhysicalDeviceProperties) F(vkGetPhysicalDeviceQueueFamilyProperties) \
    F(vkGetPhysicalDeviceMemoryProperties) F(vkCreateDevice) F(vkCreateWin32SurfaceKHR) F(vkGetPhysicalDeviceSurfaceSupportKHR) \
    F(vkGetPhysicalDeviceSurfaceCapabilitiesKHR) F(vkGetPhysicalDeviceSurfaceFormatsKHR) F(vkGetPhysicalDeviceSurfacePresentModesKHR) F(vkGetDeviceProcAddr)
#define DEVICE_FUNCS(F) F(vkGetDeviceQueue) F(vkCreateSwapchainKHR) F(vkGetSwapchainImagesKHR) F(vkCreateImageView) F(vkCreateRenderPass) \
    F(vkCreateFramebuffer) F(vkCreateBuffer) F(vkCreateImage) F(vkGetBufferMemoryRequirements) F(vkGetImageMemoryRequirements) F(vkAllocateMemory) \
    F(vkBindBufferMemory) F(vkBindImageMemory) F(vkMapMemory) F(vkCreateSampler) F(vkCreateDescriptorSetLayout) F(vkCreateDescriptorPool) \
    F(vkAllocateDescriptorSets) F(vkUpdateDescriptorSets) F(vkCreatePipelineLayout) F(vkCreateShaderModule) F(vkCreateGraphicsPipelines) \
    F(vkCreateCommandPool) F(vkAllocateCommandBuffers) F(vkBeginCommandBuffer) F(vkEndCommandBuffer) F(vkCmdPipelineBarrier) F(vkCmdCopyBufferToImage) \
    F(vkCmdCopyImageToBuffer) F(vkCmdBeginRenderPass) F(vkCmdEndRenderPass) F(vkCmdBindPipeline) F(vkCmdBindDescriptorSets) F(vkCmdBindVertexBuffers) \
    F(vkCmdBindIndexBuffer) F(vkCmdPushConstants) F(vkCmdDrawIndexed) F(vkCreateSemaphore) F(vkCreateFence) F(vkWaitForFences) F(vkResetFences) \
    F(vkAcquireNextImageKHR) F(vkQueueSubmit) F(vkQueuePresentKHR) F(vkDeviceWaitIdle)
INSTANCE_FUNCS(F)
DEVICE_FUNCS(F)
#undef F

static VkPhysicalDeviceMemoryProperties mem;
static VkDeviceMemory allocate(const VkMemoryRequirements &rq, VkMemoryPropertyFlags want) {
    for (uint32_t i = 0; i < mem.memoryTypeCount; i++)
        if ((rq.memoryTypeBits >> i & 1) && (mem.memoryTypes[i].propertyFlags & want) == want) {
            VkMemoryAllocateInfo ai = {VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, nullptr, rq.size, i};
            VkDeviceMemory m;
            VK(vkAllocateMemory(dev, &ai, nullptr, &m));
            return m;
        }
    fail("no memory type for 0x%x", want);
}
static VkBuffer buffer(VkDeviceSize size, VkBufferUsageFlags usage, void **map) {
    VkBufferCreateInfo ci = {VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
    ci.size = size;
    ci.usage = usage;
    VkBuffer b;
    VK(vkCreateBuffer(dev, &ci, nullptr, &b));
    VkMemoryRequirements rq;
    vkGetBufferMemoryRequirements(dev, b, &rq);
    VkDeviceMemory m = allocate(rq, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
    VK(vkBindBufferMemory(dev, b, m, 0));
    VK(vkMapMemory(dev, m, 0, VK_WHOLE_SIZE, 0, map));
    return b;
}
static VkImage image(VkFormat f, int w, int h, VkImageUsageFlags usage) {
    VkImageCreateInfo ci = {VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
    ci.imageType = VK_IMAGE_TYPE_2D;
    ci.format = f;
    ci.extent = {uint32_t(w), uint32_t(h), 1};
    ci.mipLevels = ci.arrayLayers = 1;
    ci.samples = VK_SAMPLE_COUNT_1_BIT;
    ci.usage = usage;
    VkImage im;
    VK(vkCreateImage(dev, &ci, nullptr, &im));
    VkMemoryRequirements rq;
    vkGetImageMemoryRequirements(dev, im, &rq);
    VK(vkBindImageMemory(dev, im, allocate(rq, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT), 0));
    return im;
}
static VkImageView view(VkImage im, VkFormat f, VkImageAspectFlags a) {
    VkImageViewCreateInfo ci = {VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
    ci.image = im;
    ci.viewType = VK_IMAGE_VIEW_TYPE_2D;
    ci.format = f;
    ci.subresourceRange = {a, 0, 1, 0, 1};
    VkImageView v;
    VK(vkCreateImageView(dev, &ci, nullptr, &v));
    return v;
}
static void barrier(VkCommandBuffer cb, VkImage im, VkImageLayout from, VkImageLayout to) {
    VkImageMemoryBarrier b = {VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER};
    b.srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT;
    b.dstAccessMask = VK_ACCESS_MEMORY_READ_BIT | VK_ACCESS_MEMORY_WRITE_BIT;
    b.oldLayout = from;
    b.newLayout = to;
    b.srcQueueFamilyIndex = b.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    b.image = im;
    b.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, 0, 0, nullptr, 0, nullptr, 1, &b);
}

int main(int argc, char **argv) {
    parse(argc, argv, "cubevk");
    make_scene();
    HWND h = open_window("cubevk (Vulkan)");
    HMODULE dll = LoadLibraryA("vulkan-1.dll");
    gipa = dll ? (PFN_vkGetInstanceProcAddr)(void *)GetProcAddress(dll, "vkGetInstanceProcAddr") : nullptr;
    if (!gipa) fail("no vulkan-1.dll");
    auto create = (PFN_vkCreateInstance)gipa(nullptr, "vkCreateInstance");
    if (!create) fail("no vkCreateInstance");
    VkApplicationInfo app = {VK_STRUCTURE_TYPE_APPLICATION_INFO, nullptr, "cubevk", 1, nullptr, 0, VK_API_VERSION_1_0};
    const char *iext[] = {VK_KHR_SURFACE_EXTENSION_NAME, VK_KHR_WIN32_SURFACE_EXTENSION_NAME};
    VkInstanceCreateInfo ii = {VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, nullptr, 0, &app, 0, nullptr, 2, iext};
    VK(create(&ii, nullptr, &instance));
#define F(n) if (!(n = (PFN_##n)gipa(instance, #n))) fail("no %s", #n);
    INSTANCE_FUNCS(F)
#undef F
    VkWin32SurfaceCreateInfoKHR si = {VK_STRUCTURE_TYPE_WIN32_SURFACE_CREATE_INFO_KHR, nullptr, 0, GetModuleHandleA(nullptr), h};
    VkSurfaceKHR surface;
    VK(vkCreateWin32SurfaceKHR(instance, &si, nullptr, &surface));
    VkPhysicalDevice pds[8], pd = nullptr;
    uint32_t n = 8, family = 0;
    VK(vkEnumeratePhysicalDevices(instance, &n, pds));
    for (uint32_t i = 0; i < n && !pd; i++) {
        VkQueueFamilyProperties q[16];
        uint32_t nq = 16;
        vkGetPhysicalDeviceQueueFamilyProperties(pds[i], &nq, q);
        for (uint32_t j = 0; j < nq && !pd; j++) {
            VkBool32 ok = VK_FALSE;
            vkGetPhysicalDeviceSurfaceSupportKHR(pds[i], j, surface, &ok);
            if (ok && (q[j].queueFlags & VK_QUEUE_GRAPHICS_BIT)) {
                pd = pds[i];
                family = j;
            }
        }
    }
    if (!pd) fail("none of %u devices can draw to the window", n);
    VkPhysicalDeviceProperties props;
    vkGetPhysicalDeviceProperties(pd, &props);
    vkGetPhysicalDeviceMemoryProperties(pd, &mem);
    say("device \"%s\" Vulkan %u.%u.%u", props.deviceName, VK_VERSION_MAJOR(props.apiVersion), VK_VERSION_MINOR(props.apiVersion), VK_VERSION_PATCH(props.apiVersion));
    float prio = 1;
    VkDeviceQueueCreateInfo qi = {VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, nullptr, 0, family, 1, &prio};
    const char *dext[] = {VK_KHR_SWAPCHAIN_EXTENSION_NAME};
    VkDeviceCreateInfo di = {VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, nullptr, 0, 1, &qi, 0, nullptr, 1, dext, nullptr};
    VK(vkCreateDevice(pd, &di, nullptr, &dev));
#define F(n) if (!(n = (PFN_##n)vkGetDeviceProcAddr(dev, #n))) fail("no %s", #n);
    DEVICE_FUNCS(F)
#undef F
    VkQueue queue;
    vkGetDeviceQueue(dev, family, 0, &queue);

    VkSurfaceCapabilitiesKHR caps;
    VK(vkGetPhysicalDeviceSurfaceCapabilitiesKHR(pd, surface, &caps));
    VkSurfaceFormatKHR sf[32], pick = {};
    n = 32;
    VK(vkGetPhysicalDeviceSurfaceFormatsKHR(pd, surface, &n, sf));
    for (uint32_t i = 0; i < n && !pick.format; i++)
        if (sf[i].format == VK_FORMAT_B8G8R8A8_UNORM || sf[i].format == VK_FORMAT_R8G8B8A8_UNORM) pick = sf[i];
    if (!pick.format) fail("no 8-bit UNORM surface format among %u", n);
    VkPresentModeKHR pm[8], mode = VK_PRESENT_MODE_FIFO_KHR;
    uint32_t nm = 8;
    VK(vkGetPhysicalDeviceSurfacePresentModesKHR(pd, surface, &nm, pm));
    for (uint32_t i = 0; i < nm; i++)
        if (!opt.vsync && (pm[i] == VK_PRESENT_MODE_IMMEDIATE_KHR || (pm[i] == VK_PRESENT_MODE_MAILBOX_KHR && mode == VK_PRESENT_MODE_FIFO_KHR))) mode = pm[i];
    VkExtent2D ext = caps.currentExtent.width != ~0u ? caps.currentExtent : VkExtent2D{uint32_t(opt.width), uint32_t(opt.height)};
    int w = ext.width, ht = ext.height;
    bool can_read = caps.supportedUsageFlags & VK_IMAGE_USAGE_TRANSFER_SRC_BIT;
    if (opt.frames && !can_read) fail("the swapchain's images cannot be read back");
    VkSwapchainCreateInfoKHR sci = {VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR};
    sci.surface = surface;
    sci.minImageCount = caps.maxImageCount ? (caps.maxImageCount < 3 ? caps.maxImageCount : caps.minImageCount > 3 ? caps.minImageCount : 3) : caps.minImageCount > 3 ? caps.minImageCount : 3;
    sci.imageFormat = pick.format;
    sci.imageColorSpace = pick.colorSpace;
    sci.imageExtent = ext;
    sci.imageArrayLayers = 1;
    sci.imageUsage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | (can_read ? VK_IMAGE_USAGE_TRANSFER_SRC_BIT : 0);
    sci.preTransform = caps.currentTransform;
    sci.compositeAlpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR;
    sci.presentMode = mode;
    sci.clipped = VK_TRUE;
    VkSwapchainKHR sc;
    VK(vkCreateSwapchainKHR(dev, &sci, nullptr, &sc));
    VkImage images[16];
    uint32_t ni = 16;
    VK(vkGetSwapchainImagesKHR(dev, sc, &ni, images));
    say("swapchain %dx%d, %u images, format %d, present mode %d", w, ht, ni, pick.format, mode);

    VkAttachmentDescription att[2] = {};
    att[0].format = pick.format;
    att[0].samples = att[1].samples = VK_SAMPLE_COUNT_1_BIT;
    att[0].loadOp = att[1].loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
    att[0].storeOp = VK_ATTACHMENT_STORE_OP_STORE;
    att[1].storeOp = att[0].stencilStoreOp = att[1].stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
    att[0].stencilLoadOp = att[1].stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
    att[0].finalLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
    att[1].format = VK_FORMAT_D32_SFLOAT;
    att[1].finalLayout = VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL;
    VkAttachmentReference cr = {0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL}, dr = {1, VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL};
    VkSubpassDescription sub = {};
    sub.colorAttachmentCount = 1;
    sub.pColorAttachments = &cr;
    sub.pDepthStencilAttachment = &dr;
    const VkPipelineStageFlags stages = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT | VK_PIPELINE_STAGE_EARLY_FRAGMENT_TESTS_BIT | VK_PIPELINE_STAGE_LATE_FRAGMENT_TESTS_BIT;
    const VkAccessFlags acc = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT | VK_ACCESS_DEPTH_STENCIL_ATTACHMENT_WRITE_BIT;
    VkSubpassDependency dep = {VK_SUBPASS_EXTERNAL, 0, stages, stages, acc, acc, 0};
    VkRenderPassCreateInfo rpi = {VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO, nullptr, 0, 2, att, 1, &sub, 1, &dep};
    VkRenderPass rp;
    VK(vkCreateRenderPass(dev, &rpi, nullptr, &rp));
    VkImageView dv = view(image(VK_FORMAT_D32_SFLOAT, w, ht, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT), VK_FORMAT_D32_SFLOAT, VK_IMAGE_ASPECT_DEPTH_BIT);
    VkFramebuffer fb[16];
    for (uint32_t i = 0; i < ni; i++) {
        VkImageView v[2] = {view(images[i], pick.format, VK_IMAGE_ASPECT_COLOR_BIT), dv};
        VkFramebufferCreateInfo fi = {VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO, nullptr, 0, rp, 2, v, uint32_t(w), uint32_t(ht), 1};
        VK(vkCreateFramebuffer(dev, &fi, nullptr, &fb[i]));
    }

    void *map, *rmap;
    VkBuffer data = buffer(4096 + tex_size * tex_size * 4, VK_BUFFER_USAGE_VERTEX_BUFFER_BIT | VK_BUFFER_USAGE_INDEX_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &map);
    VkBuffer back = buffer(VkDeviceSize(w) * ht * 4, VK_BUFFER_USAGE_TRANSFER_DST_BIT, &rmap);
    memcpy(map, vertices, sizeof vertices);
    for (int i = 0; i < 24; i++) ((Vertex *)map)[i].color = swap_rb(vertices[i].color);
    memcpy((char *)map + 2048, indices, sizeof indices);
    for (int i = 0; i < tex_size * tex_size; i++) ((uint32_t *)((char *)map + 4096))[i] = swap_rb(texels[i]);
    VkImage tex = image(VK_FORMAT_R8G8B8A8_UNORM, tex_size, tex_size, VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkSamplerCreateInfo smi = {VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
    smi.magFilter = smi.minFilter = VK_FILTER_LINEAR;
    smi.addressModeU = smi.addressModeV = smi.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    VkSampler smp;
    VK(vkCreateSampler(dev, &smi, nullptr, &smp));

    VkDescriptorSetLayoutBinding bind = {0, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, nullptr};
    VkDescriptorSetLayoutCreateInfo dli = {VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, nullptr, 0, 1, &bind};
    VkDescriptorSetLayout dl;
    VK(vkCreateDescriptorSetLayout(dev, &dli, nullptr, &dl));
    VkDescriptorPoolSize ps = {VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1};
    VkDescriptorPoolCreateInfo dpi = {VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, nullptr, 0, 1, 1, &ps};
    VkDescriptorPool dp;
    VK(vkCreateDescriptorPool(dev, &dpi, nullptr, &dp));
    VkDescriptorSetAllocateInfo dai = {VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, nullptr, dp, 1, &dl};
    VkDescriptorSet ds;
    VK(vkAllocateDescriptorSets(dev, &dai, &ds));
    VkDescriptorImageInfo dii = {smp, view(tex, VK_FORMAT_R8G8B8A8_UNORM, VK_IMAGE_ASPECT_COLOR_BIT), VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
    VkWriteDescriptorSet wr = {VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, nullptr, ds, 0, 0, 1, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, &dii, nullptr, nullptr};
    vkUpdateDescriptorSets(dev, 1, &wr, 0, nullptr);
    VkPushConstantRange pcr = {VK_SHADER_STAGE_VERTEX_BIT, 0, 80};
    VkPipelineLayoutCreateInfo pli = {VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, nullptr, 0, 1, &dl, 1, &pcr};
    VkPipelineLayout pl;
    VK(vkCreatePipelineLayout(dev, &pli, nullptr, &pl));

    VkShaderModule mods[2];
    VkShaderModuleCreateInfo m0 = {VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, nullptr, 0, sizeof cube_vert, (const uint32_t *)cube_vert};
    VkShaderModuleCreateInfo m1 = {VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, nullptr, 0, sizeof cube_frag, (const uint32_t *)cube_frag};
    VK(vkCreateShaderModule(dev, &m0, nullptr, &mods[0]));
    VK(vkCreateShaderModule(dev, &m1, nullptr, &mods[1]));
    VkPipelineShaderStageCreateInfo st[2] = {
        {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_VERTEX_BIT, mods[0], "main", nullptr},
        {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_FRAGMENT_BIT, mods[1], "main", nullptr}};
    VkVertexInputBindingDescription vb = {0, sizeof(Vertex), VK_VERTEX_INPUT_RATE_VERTEX};
    VkVertexInputAttributeDescription va[4] = {{0, 0, VK_FORMAT_R32G32B32_SFLOAT, 0}, {1, 0, VK_FORMAT_R32G32B32_SFLOAT, 12},
                                               {2, 0, VK_FORMAT_R8G8B8A8_UNORM, 24}, {3, 0, VK_FORMAT_R32G32_SFLOAT, 28}};
    VkPipelineVertexInputStateCreateInfo vi = {VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO, nullptr, 0, 1, &vb, 4, va};
    VkPipelineInputAssemblyStateCreateInfo ia = {VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO, nullptr, 0, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, VK_FALSE};
    VkViewport vp = {0, 0, float(w), float(ht), 0, 1};
    VkRect2D rect = {{0, 0}, ext};
    VkPipelineViewportStateCreateInfo vps = {VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, nullptr, 0, 1, &vp, 1, &rect};
    VkPipelineRasterizationStateCreateInfo rs = {VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO};
    rs.cullMode = VK_CULL_MODE_BACK_BIT;
    rs.frontFace = VK_FRONT_FACE_CLOCKWISE;
    rs.lineWidth = 1;
    VkPipelineMultisampleStateCreateInfo ms = {VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO};
    ms.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;
    VkPipelineDepthStencilStateCreateInfo dss = {VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO};
    dss.depthTestEnable = dss.depthWriteEnable = VK_TRUE;
    dss.depthCompareOp = VK_COMPARE_OP_LESS;
    VkPipelineColorBlendAttachmentState ba = {};
    ba.colorWriteMask = 15;
    VkPipelineColorBlendStateCreateInfo bs = {VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO};
    bs.attachmentCount = 1;
    bs.pAttachments = &ba;
    VkGraphicsPipelineCreateInfo gp = {VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO};
    gp.stageCount = 2;
    gp.pStages = st;
    gp.pVertexInputState = &vi;
    gp.pInputAssemblyState = &ia;
    gp.pViewportState = &vps;
    gp.pRasterizationState = &rs;
    gp.pMultisampleState = &ms;
    gp.pDepthStencilState = &dss;
    gp.pColorBlendState = &bs;
    gp.layout = pl;
    gp.renderPass = rp;
    VkPipeline pipe;
    VK(vkCreateGraphicsPipelines(dev, VK_NULL_HANDLE, 1, &gp, nullptr, &pipe));

    const uint32_t N = 2;
    VkCommandPoolCreateInfo cpi = {VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, nullptr, VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, family};
    VkCommandPool cp;
    VK(vkCreateCommandPool(dev, &cpi, nullptr, &cp));
    VkCommandBufferAllocateInfo cai = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, nullptr, cp, VK_COMMAND_BUFFER_LEVEL_PRIMARY, N};
    VkCommandBuffer cbs[N];
    VK(vkAllocateCommandBuffers(dev, &cai, cbs));
    VkSemaphore acquired[N], drawn[16];
    VkFence done[N];
    VkSemaphoreCreateInfo smc = {VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO};
    VkFenceCreateInfo fci = {VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, nullptr, VK_FENCE_CREATE_SIGNALED_BIT};
    for (uint32_t i = 0; i < N; i++) {
        VK(vkCreateSemaphore(dev, &smc, nullptr, &acquired[i]));
        VK(vkCreateFence(dev, &fci, nullptr, &done[i]));
    }
    for (uint32_t i = 0; i < ni; i++) VK(vkCreateSemaphore(dev, &smc, nullptr, &drawn[i]));
    uint32_t frame = 0;
    bool uploaded = false;

    int r = run([&](float angle, Image *shot) {
        uint32_t k = frame++ % N, i;
        VkCommandBuffer cb = cbs[k];
        VK(vkWaitForFences(dev, 1, &done[k], VK_TRUE, 120000000000ull));
        VK(vkResetFences(dev, 1, &done[k]));
        VK(vkAcquireNextImageKHR(dev, sc, 120000000000ull, acquired[k], VK_NULL_HANDLE, &i));
        VkCommandBufferBeginInfo bi = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, nullptr, VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT, nullptr};
        VK(vkBeginCommandBuffer(cb, &bi));
        if (!uploaded) {
            barrier(cb, tex, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
            VkBufferImageCopy c = {4096, 0, 0, {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, {0, 0, 0}, {tex_size, tex_size, 1}};
            vkCmdCopyBufferToImage(cb, data, tex, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &c);
            barrier(cb, tex, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
            uploaded = true;
        }
        VkClearValue cv[2] = {};
        memcpy(cv[0].color.float32, clear_rgba, 16);
        cv[1].depthStencil.depth = 1;
        VkRenderPassBeginInfo rb = {VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO, nullptr, rp, fb[i], rect, 2, cv};
        vkCmdBeginRenderPass(cb, &rb, VK_SUBPASS_CONTENTS_INLINE);
        Constants c = constants(angle, w, ht);
        float pc[20];
        memcpy(pc, &c.mvp, 64);
        for (int j = 0; j < 3; j++) pc[16 + j] = c.world.m[j][0] * light.x + c.world.m[j][1] * light.y + c.world.m[j][2] * light.z;
        pc[19] = 0;
        VkDeviceSize zero = 0;
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pl, 0, 1, &ds, 0, nullptr);
        vkCmdBindVertexBuffers(cb, 0, 1, &data, &zero);
        vkCmdBindIndexBuffer(cb, data, 2048, VK_INDEX_TYPE_UINT16);
        vkCmdPushConstants(cb, pl, VK_SHADER_STAGE_VERTEX_BIT, 0, 80, pc);
        vkCmdDrawIndexed(cb, 36, 1, 0, 0, 0);
        vkCmdEndRenderPass(cb);
        if (shot) {
            barrier(cb, images[i], VK_IMAGE_LAYOUT_PRESENT_SRC_KHR, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
            VkBufferImageCopy bc = {0, 0, 0, {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, {0, 0, 0}, {uint32_t(w), uint32_t(ht), 1}};
            vkCmdCopyImageToBuffer(cb, images[i], VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, back, 1, &bc);
            barrier(cb, images[i], VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, VK_IMAGE_LAYOUT_PRESENT_SRC_KHR);
        }
        VK(vkEndCommandBuffer(cb));
        VkPipelineStageFlags ws = VK_PIPELINE_STAGE_ALL_COMMANDS_BIT;
        VkSubmitInfo sub = {VK_STRUCTURE_TYPE_SUBMIT_INFO, nullptr, 1, &acquired[k], &ws, 1, &cb, 1, &drawn[i]};
        VK(vkQueueSubmit(queue, 1, &sub, done[k]));
        VkPresentInfoKHR pi = {VK_STRUCTURE_TYPE_PRESENT_INFO_KHR, nullptr, 1, &drawn[i], 1, &sc, &i, nullptr};
        VK(vkQueuePresentKHR(queue, &pi));
        if (shot) {
            VK(vkDeviceWaitIdle(dev));
            read_rows(*shot, w, ht, rmap, w * 4, pick.format == VK_FORMAT_R8G8B8A8_UNORM);
        }
    });
    vkDeviceWaitIdle(dev);
    return r;
}
