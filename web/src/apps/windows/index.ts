// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import { defineGroup } from "../types.ts";
import wine from "./wine.ts";
export default defineGroup({ id: "windows", title: "Windows", desc: "Windows programs and Direct3D through Wine", colors: ["#38bdf8", "#1e3a8a"] }, [wine]);
