// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Layered rendering without geometry shaders (.agents/vk.md, "Layered
// rendering"). WebGPU has no geometry stage and no gl_Layer, but the one
// geometry shader engines need most is a pass-through that only routes
// each triangle to a layer of a layered framebuffer (Unreal Engine's
// WriteToSliceGS, which renders volume textures slice by slice: the
// vertex stage writes the slice as a varying, the geometry stage copies
// every input to its output and the slice to gl_Layer). Such a pipeline
// is made without its geometry stage: the vertex stage's output at the
// layer's location culls the vertices of other layers than the override
// kwvk_layer (vk-shader.ts opts.layerOut), and the render pass draws once
// per layer (vk-exec.ts). Any other geometry shader is refused, named.

/** What passThroughLayer found: the vertex output location that carries the layer. */
export interface LayerPassThrough {
	layerLocation: number;
}

const OP = {
	Name: 5, MemberName: 6, String: 7, Line: 8, Extension: 10, ExtInstImport: 11, MemoryModel: 14, EntryPoint: 15, ExecutionMode: 16, Capability: 17,
	TypeVoid: 19, TypeBool: 20, TypeInt: 21, TypeFloat: 22, TypeVector: 23, TypeArray: 28, TypeStruct: 30, TypePointer: 32, TypeFunction: 33,
	Constant: 43, ConstantComposite: 44, Function: 54, FunctionEnd: 56, Variable: 59, Load: 61, Store: 62, AccessChain: 65, InBoundsAccessChain: 66,
	Decorate: 71, MemberDecorate: 72, CopyObject: 83, CompositeExtract: 81, Label: 248, Return: 253, EmitVertex: 218, EndPrimitive: 219,
	Source: 3, SourceExtension: 4, SourceContinued: 2, NoLine: 317, ModuleProcessed: 330, DecorateString: 5632, MemberDecorateString: 5633,
};
// instructions of the module's preamble and types the analysis ignores
const IGNORED = new Set([OP.Name, OP.MemberName, OP.String, OP.Line, OP.NoLine, OP.Extension, OP.ExtInstImport, OP.MemoryModel, OP.Capability, OP.Source, OP.SourceExtension, OP.SourceContinued, OP.ModuleProcessed, OP.DecorateString, OP.MemberDecorateString, OP.TypeVoid, OP.TypeBool, OP.TypeInt, OP.TypeFloat, OP.TypeVector, OP.TypeStruct, OP.TypeFunction, OP.ConstantComposite]);
const BI_POSITION = 0;
const BI_LAYER = 9;
const SC_INPUT = 1;
const SC_OUTPUT = 3;
// execution modes
const EM_INVOCATIONS = 0;
const EM_TRIANGLES = 22;
const EM_OUTPUT_TRIANGLE_STRIP = 29;

/**
 * Whether a geometry stage (SPIR-V, entry point `entry`) is a pass-through
 * that only selects the layer: triangles in, one triangle strip of three
 * vertices out, one invocation, and before each of its three EmitVertex
 * every output is the same input of the vertex emitted so far (input
 * vertex i for the i-th emit: the same Location, or Position), with
 * gl_Layer an integer input of a Location of that vertex, the same for
 * all three. Nothing else may happen: no other instruction, resource,
 * builtin or function. Returns the layer's location, or why not.
 */
export function passThroughLayer(code: Uint8Array, entry: string): LayerPassThrough | string {
	if (code.length < 20 || code.length & 3) return "bad SPIR-V";
	const w = new Uint32Array(code.buffer.slice(code.byteOffset, code.byteOffset + code.length));
	if (w[0] !== 0x07230203) return "bad SPIR-V";
	const consts = new Map<number, number>();
	const loc = new Map<number, number>();
	const builtin = new Map<number, number>();
	const memberBuiltin = new Map<string, number>(); // "struct.member"
	const ptrs = new Map<number, { cls: number; type: number }>();
	const arrays = new Map<number, number>(); // array type -> element type
	const vars = new Map<number, { cls: number; type: number }>(); // Input/Output variables, by their pointee type
	let ep: number | undefined;
	const modes = new Map<number, number>();
	let fns = 0;
	// symbolic values: [variable, path] (a load, access chain or extract of an Input/Output variable)
	const sym = new Map<number, { v: number; path: number[] }>();
	const outs = new Map<string, { v: number; path: number[] }>(); // output slot -> input
	const emits: Map<string, { v: number; path: number[] }>[] = [];
	let ended = false;
	const name = (a: Uint32Array) => {
		let s = "";
		for (const x of a) {
			for (let b = 0; b < 4; b++) {
				const c = (x >>> (8 * b)) & 255;
				if (!c) return s;
				s += String.fromCharCode(c);
			}
		}
		return s;
	};
	for (let i = 5; i < w.length; ) {
		const op = w[i]! & 0xffff;
		const n = w[i]! >>> 16;
		if (!n || i + n > w.length) return "bad SPIR-V";
		const a = w.subarray(i + 1, i + n);
		i += n;
		if (IGNORED.has(op)) continue;
		switch (op) {
			case OP.EntryPoint:
				if (a[0] === 3 && name(a.subarray(2)) === entry) ep = a[1];
				continue;
			case OP.ExecutionMode:
				if (a[0] === ep || ep === undefined) modes.set(a[1]!, a[2] ?? 1);
				continue;
			case OP.Decorate:
				if (a[1] === 30) loc.set(a[0]!, a[2]!);
				else if (a[1] === 11) builtin.set(a[0]!, a[2]!);
				else if (a[1] === 31) return "a Component decoration";
				else if (a[1] === 34 || a[1] === 33) return "a descriptor";
				continue;
			case OP.MemberDecorate:
				if (a[2] === 11) memberBuiltin.set(`${a[0]}.${a[1]}`, a[3]!);
				else if (a[2] === 30) return "a member Location";
				continue;
			case OP.Constant:
				consts.set(a[1]!, a[2]!);
				continue;
			case OP.TypeArray:
				arrays.set(a[0]!, a[1]!);
				continue;
			case OP.TypePointer:
				ptrs.set(a[0]!, { cls: a[1]!, type: a[2]! });
				continue;
			case OP.Variable: {
				const p = ptrs.get(a[0]!);
				if (a[2] !== SC_INPUT && a[2] !== SC_OUTPUT) return `a variable of storage class ${a[2]}`;
				vars.set(a[1]!, { cls: a[2]!, type: p!.type });
				continue;
			}
			case OP.Function:
				if (++fns > 1) return "more than one function";
				continue;
			case OP.Label:
				if (fns !== 1 || ended) return "control flow";
				continue;
			case OP.Load: {
				const s = sym.get(a[2]!) ?? (vars.has(a[2]!) ? { v: a[2]!, path: [] } : undefined);
				if (!s) return "a load of something else than an input";
				sym.set(a[1]!, s);
				continue;
			}
			case OP.AccessChain:
			case OP.InBoundsAccessChain: {
				const s = sym.get(a[2]!) ?? (vars.has(a[2]!) ? { v: a[2]!, path: [] } : undefined);
				if (!s) return "an access chain into something else than an interface variable";
				const idx = [...a.subarray(3)].map((id) => consts.get(id));
				if (idx.some((x) => x === undefined)) return "a dynamic index";
				sym.set(a[1]!, { v: s.v, path: [...s.path, ...(idx as number[])] });
				continue;
			}
			case OP.CompositeExtract: {
				const s = sym.get(a[2]!);
				if (!s) return "an extract of something else than an input";
				sym.set(a[1]!, { v: s.v, path: [...s.path, ...a.subarray(3)] });
				continue;
			}
			case OP.CopyObject: {
				const s = sym.get(a[2]!);
				if (!s) return "a copy of something else than an input";
				sym.set(a[1]!, s);
				continue;
			}
			case OP.Store: {
				const dst = sym.get(a[0]!) ?? (vars.has(a[0]!) ? { v: a[0]!, path: [] } : undefined);
				const src = sym.get(a[1]!);
				if (!dst || vars.get(dst.v)?.cls !== SC_OUTPUT) return "a store to something else than an output";
				if (!src || vars.get(src.v)?.cls !== SC_INPUT) return "an output that is not an input";
				outs.set(`${dst.v}:${dst.path.join(".")}`, src);
				continue;
			}
			case OP.EmitVertex:
				emits.push(new Map(outs));
				continue;
			case OP.EndPrimitive:
				if (emits.length !== 3) return "EndPrimitive between vertices";
				continue;
			case OP.Return:
				ended = true;
				continue;
			case OP.FunctionEnd:
				continue;
			default:
				return `an instruction other than loads, access chains, extracts, stores and EmitVertex (opcode ${op})`;
		}
	}
	if (ep === undefined) return `no geometry entry point ${entry}`;
	if (!modes.has(EM_TRIANGLES) || !modes.has(EM_OUTPUT_TRIANGLE_STRIP)) return "not triangles in, a triangle strip out";
	if ((modes.get(EM_INVOCATIONS) ?? 1) !== 1) return "more than one invocation";
	if (emits.length !== 3) return `${emits.length} vertices emitted (3 needed)`;
	// what an interface slot is: its Location, or its builtin, with the rest of the path
	const slot = (v: number, path: number[]): string | undefined => {
		if (loc.has(v)) return `l${loc.get(v)}${path.length ? `.${path.join(".")}` : ""}`;
		if (builtin.has(v)) return `b${builtin.get(v)}${path.length ? `.${path.join(".")}` : ""}`;
		const t = vars.get(v)!.type;
		const mb = memberBuiltin.get(`${t}.${path[0]}`);
		return mb !== undefined ? `b${mb}${path.length > 1 ? `.${path.slice(1).join(".")}` : ""}` : undefined;
	};
	// an input's per-vertex part: [vertex, slot]
	const input = (s: { v: number; path: number[] }): [number, string | undefined] => {
		// inputs are arrays of the vertices: the first index is the vertex
		const [k, ...rest] = s.path;
		if (k === undefined) return [-1, undefined];
		if (loc.has(s.v) || builtin.has(s.v)) return [k, slot(s.v, rest)];
		// gl_in[]: an array of the gl_PerVertex block, its members' builtins
		const mb = rest.length ? memberBuiltin.get(`${arrays.get(vars.get(s.v)!.type)}.${rest[0]}`) : undefined;
		return [k, mb !== undefined ? `b${mb}${rest.length > 1 ? `.${rest.slice(1).join(".")}` : ""}` : undefined];
	};
	let layer: number | undefined;
	let position = 0;
	for (let k = 0; k < 3; k++) {
		for (const [key, src] of emits[k]!) {
			const [ov, path] = key.split(":");
			const out = slot(Number(ov), path ? path.split(".").map(Number) : []);
			const [vk, from] = input(src);
			if (vk !== k) return `vertex ${k} takes input vertex ${vk}`;
			if (out === `b${BI_LAYER}`) {
				const l = from?.startsWith("l") && !from.includes(".") ? Number(from.slice(1)) : undefined;
				if (l === undefined) return "gl_Layer is not an input's location";
				if (layer !== undefined && layer !== l) return "gl_Layer from different locations";
				layer = l;
				continue;
			}
			if (!out || out !== from) return `output ${out ?? "?"} is input ${from ?? "?"}`;
			if (out === `b${BI_POSITION}`) position++;
			// besides the position, only PointSize, ClipDistance and CullDistance pass through
			else if (out.startsWith("b") && !/^b[134](\.|$)/.test(out)) return `builtin output ${out.slice(1)}`;
		}
	}
	if (layer === undefined) return "no gl_Layer written";
	if (position !== 3) return "the position is not passed through";
	return { layerLocation: layer };
}
