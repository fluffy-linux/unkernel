// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The launcher's Windows folder: Windows programs in Wine, and Direct3D from
// 8 to 12 on the browser's WebGL2 (guest GL) and WebGPU (guest Vulkan);
// ../wine.ts has what they share.
// One file per app in this folder, listed below in the order it shows them.
import { defineGroup } from "../types.ts";
import wine from "./wine.ts";
import winarch from "./winarch.ts";
import windoom from "./windoom.ts";
import imguidx11 from "./imguidx11.ts";
import d3d8cube32 from "./d3d8cube32.ts";
import d3d9cube from "./d3d9cube.ts";
import d3d9dxvk from "./d3d9dxvk.ts";
import d3d11cube from "./d3d11cube.ts";
import d3d11dxvk from "./d3d11dxvk.ts";
import d3d12cube from "./d3d12cube.ts";

export default defineGroup({
	id: "windows", title: "Windows", desc: "Windows programs in Wine, and Direct3D on this browser's GPU",
	// Four panes (crafted).
	icon: { svg: '<path d="M3 3h8.3v8.3H3Zm9.7 0H21v8.3h-8.3ZM3 12.7h8.3V21H3Zm9.7 0H21V21h-8.3Z"/>' },
	colors: ["#0284c7", "#172554"],
}, [wine, winarch, windoom, imguidx11, d3d8cube32, d3d9cube, d3d9dxvk, d3d11cube, d3d11dxvk, d3d12cube]);
