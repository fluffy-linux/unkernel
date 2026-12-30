// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Multi-dimensional workgroups with subgroup builtins. WGSL (naga's
// validator, Firefox's) refuses @builtin(subgroup_id) and
// @builtin(subgroup_invocation_id) unless the workgroup is
// one-dimensional (UE 5.0's 16x16 and 8x8 compute shaders read
// SubgroupLocalInvocationId). A compute entry point with LocalSize X Y Z
// (Y or Z > 1) that reads SubgroupId or SubgroupLocalInvocationId gets
// LocalSize X*Y*Z 1 1: LocalInvocationIndex, WorkgroupId and
// NumWorkgroups keep their values (the index is z*X*Y + y*X + x either
// way), and LocalInvocationId and GlobalInvocationId become Private
// variables the entry point fills first from the index and WorkgroupId
// (added to the interface when the shader lacks them). Vulkan does not
// say how invocations of a multi-dimensional workgroup form subgroups;
// drivers take them in index order, as WebGPU then does. A WorkgroupSize
// builtin constant keeps its value, its decoration dropped (it would
// override LocalSize). LocalSizeId (spec-constant sizes) is left alone.

const OP_ENTRY_POINT: u32 = 15;
const OP_EXECUTION_MODE: u32 = 16;
const OP_TYPE_INT: u32 = 21;
const OP_TYPE_VECTOR: u32 = 23;
const OP_TYPE_POINTER: u32 = 32;
const OP_CONSTANT: u32 = 43;
const OP_CONSTANT_COMPOSITE: u32 = 44;
const OP_FUNCTION: u32 = 54;
const OP_VARIABLE: u32 = 59;
const OP_LOAD: u32 = 61;
const OP_STORE: u32 = 62;
const OP_DECORATE: u32 = 71;
const OP_COMPOSITE_CONSTRUCT: u32 = 80;
const OP_BITCAST: u32 = 124;
const OP_IADD: u32 = 128;
const OP_IMUL: u32 = 132;
const OP_UDIV: u32 = 134;
const OP_UMOD: u32 = 137;
const OP_LABEL: u32 = 248;
const DEC_BUILTIN: u32 = 11;
const BI_WORKGROUP_SIZE: u32 = 25;
const BI_WORKGROUP_ID: u32 = 26;
const BI_LOCAL_ID: u32 = 27;
const BI_GLOBAL_ID: u32 = 28;
const BI_LOCAL_INDEX: u32 = 29;
const BI_SUBGROUP_ID: u32 = 40;
const BI_SUBGROUP_LOCAL_ID: u32 = 41;
const EM_LOCAL_SIZE: u32 = 17;
const SC_INPUT: u32 = 1;
const SC_PRIVATE: u32 = 6;
const SC_FUNCTION: u32 = 7;

fn inst(op: u32, operands: &[u32]) -> impl Iterator<Item = u32> + '_ {
	std::iter::once(((operands.len() as u32 + 1) << 16) | op).chain(operands.iter().copied())
}

fn read_string(w: &[u32]) -> String {
	let mut b = Vec::new();
	'o: for x in w {
		for c in x.to_le_bytes() {
			if c == 0 {
				break 'o;
			}
			b.push(c);
		}
	}
	String::from_utf8_lossy(&b).into_owned()
}

fn string_len(w: &[u32]) -> usize {
	w.iter().position(|x| x.to_le_bytes().contains(&0)).map(|p| p + 1).unwrap_or(w.len())
}

pub fn flatten_workgroup(words: Vec<u32>, entry: &str) -> Vec<u32> {
	let mut ep: Option<u32> = None;
	let mut size: Option<[u32; 3]> = None;
	let mut builtins: Vec<(u32, u32)> = Vec::new(); // (id, builtin)
	let mut uint: Option<u32> = None;
	let mut v3: Option<u32> = None; // vec3<u32>
	let mut ptrs: Vec<(u32, u32, u32)> = Vec::new(); // (id, class, pointee)
	let mut vars: crate::HashMap<u32, u32> = crate::HashMap::default(); // Input variable -> pointer type
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		if n == 0 || i + n > words.len() {
			return words;
		}
		let a = &words[i + 1..i + n];
		match words[i] & 0xffff {
			OP_ENTRY_POINT if a.len() >= 3 && a[0] == 5 => {
				if read_string(&a[2..]) == entry {
					ep = Some(a[1]);
				}
			}
			OP_EXECUTION_MODE if a.len() >= 5 && a[1] == EM_LOCAL_SIZE && Some(a[0]) == ep => size = Some([a[2], a[3], a[4]]),
			OP_DECORATE if a.len() >= 3 && a[1] == DEC_BUILTIN => builtins.push((a[0], a[2])),
			OP_TYPE_INT if a.len() >= 3 && a[1] == 32 && a[2] == 0 => uint = uint.or(Some(a[0])),
			OP_TYPE_VECTOR if a.len() >= 3 && Some(a[1]) == uint && a[2] == 3 => v3 = v3.or(Some(a[0])),
			OP_TYPE_POINTER if a.len() >= 3 => ptrs.push((a[0], a[1], a[2])),
			OP_VARIABLE if a.len() >= 3 && a[2] == SC_INPUT => {
				vars.insert(a[1], a[0]);
			}
			OP_FUNCTION => break,
			_ => {}
		}
		i += n;
	}
	let (Some(ep), Some([x, y, z])) = (ep, size) else { return words };
	if y * z <= 1 || !builtins.iter().any(|&(_, b)| b == BI_SUBGROUP_ID || b == BI_SUBGROUP_LOCAL_ID) {
		return words;
	}
	let var_of = |b: u32| builtins.iter().find(|&&(id, bi)| bi == b && vars.contains_key(&id)).map(|&(id, _)| id);
	let lid = var_of(BI_LOCAL_ID);
	let gid = var_of(BI_GLOBAL_ID);
	// the ids are vec3<u32> (GLSL's uvec3, HLSL's uint3); anything else is left to naga
	for v in [lid, gid].into_iter().flatten() {
		let pt = vars[&v];
		if !ptrs.iter().any(|&(id, _, t)| id == pt && Some(t) == v3) {
			return words;
		}
	}
	let mut bound = words[3];
	let mut fresh = || {
		bound += 1;
		bound - 1
	};
	let recompute = lid.is_some() || gid.is_some();
	// what the prologue needs
	let (uint, v3) = match (uint, v3) {
		(Some(u), Some(v)) => (u, v),
		_ if !recompute => (0, 0),
		_ => return words,
	};
	let ptr = |class: u32, t: u32| ptrs.iter().find(|&&(_, c, p)| c == class && p == t).map(|&(id, _, _)| id);
	let mut decls: Vec<u32> = Vec::new(); // types, constants, variables, after the last global
	let mut annotations: Vec<u32> = Vec::new();
	let mut interface: Vec<u32> = Vec::new();
	let mut prologue: Vec<u32> = Vec::new();
	if recompute {
		let get_ptr = |class: u32, t: u32, decls: &mut Vec<u32>, fresh: &mut dyn FnMut() -> u32| {
			ptr(class, t).unwrap_or_else(|| {
				let id = fresh();
				decls.extend(inst(OP_TYPE_POINTER, &[id, class, t]));
				id
			})
		};
		let input = |b: u32, t: u32, decls: &mut Vec<u32>, ann: &mut Vec<u32>, ifc: &mut Vec<u32>, fresh: &mut dyn FnMut() -> u32| {
			var_of(b).unwrap_or_else(|| {
				let p = get_ptr(SC_INPUT, t, decls, fresh);
				let id = fresh();
				decls.extend(inst(OP_VARIABLE, &[p, id, SC_INPUT]));
				ann.extend(inst(OP_DECORATE, &[id, DEC_BUILTIN, b]));
				ifc.push(id);
				id
			})
		};
		let index_var = input(BI_LOCAL_INDEX, uint, &mut decls, &mut annotations, &mut interface, &mut fresh);
		let wid_var = if gid.is_some() { Some(input(BI_WORKGROUP_ID, v3, &mut decls, &mut annotations, &mut interface, &mut fresh)) } else { None };
		let konst = |v: u32, decls: &mut Vec<u32>, fresh: &mut dyn FnMut() -> u32| {
			let id = fresh();
			decls.extend(inst(OP_CONSTANT, &[uint, id, v]));
			id
		};
		let cx = konst(x, &mut decls, &mut fresh);
		let cy = konst(y, &mut decls, &mut fresh);
		let cxy = konst(x * y, &mut decls, &mut fresh);
		// a builtin the module already has may be declared signed (DXC's int SV_GroupIndex)
		let load = |v: u32, t: u32, out: &mut Vec<u32>, fresh: &mut dyn FnMut() -> u32| {
			let own = vars.get(&v).and_then(|p| ptrs.iter().find(|x| x.0 == *p)).map_or(t, |x| x.2);
			let mut r = fresh();
			out.extend(inst(OP_LOAD, &[own, r, v]));
			if own != t {
				let l = r;
				r = fresh();
				out.extend(inst(OP_BITCAST, &[t, r, l]));
			}
			r
		};
		let idx = load(index_var, uint, &mut prologue, &mut fresh);
		let (lx, t, ly, lz, l) = (fresh(), fresh(), fresh(), fresh(), fresh());
		prologue.extend(inst(OP_UMOD, &[uint, lx, idx, cx]));
		prologue.extend(inst(OP_UDIV, &[uint, t, idx, cx]));
		prologue.extend(inst(OP_UMOD, &[uint, ly, t, cy]));
		prologue.extend(inst(OP_UDIV, &[uint, lz, idx, cxy]));
		prologue.extend(inst(OP_COMPOSITE_CONSTRUCT, &[v3, l, lx, ly, lz]));
		if let Some(v) = lid {
			prologue.extend(inst(OP_STORE, &[v, l]));
		}
		if let (Some(g), Some(w)) = (gid, wid_var) {
			let cz = konst(z, &mut decls, &mut fresh);
			let cs = fresh();
			decls.extend(inst(OP_CONSTANT_COMPOSITE, &[v3, cs, cx, cy, cz]));
			let wv = load(w, v3, &mut prologue, &mut fresh);
			let (m, gv) = (fresh(), fresh());
			prologue.extend(inst(OP_IMUL, &[v3, m, wv, cs]));
			prologue.extend(inst(OP_IADD, &[v3, gv, m, l]));
			prologue.extend(inst(OP_STORE, &[g, gv]));
		}
	}
	// Private vec3<u32> pointers for the moved variables, a new one declared right after vec3<u32>
	let existing = if recompute { ptr(SC_PRIVATE, v3) } else { None };
	let new_private = recompute && existing.is_none();
	let private_ptr = existing.unwrap_or_else(|| if new_private { fresh() } else { 0 });
	let moved = |id: u32| Some(id) == lid || Some(id) == gid;

	let mut out: Vec<u32> = Vec::with_capacity(words.len() + decls.len() + prologue.len() + 32);
	out.extend_from_slice(&words[..5]);
	let mut in_fn = false;
	let mut decls_done = false;
	let mut entry_fn = false;
	let mut prologue_done = false;
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		if o == OP_FUNCTION && !in_fn {
			in_fn = true;
		}
		if in_fn && !decls_done {
			decls_done = true;
			out.extend_from_slice(&decls);
		}
		match o {
			OP_ENTRY_POINT if a.len() >= 3 && a[1] == ep => {
				let s = string_len(&a[2..]);
				let mut ops: Vec<u32> = a[..2 + s].to_vec();
				ops.extend(a[2 + s..].iter().copied().filter(|&id| !moved(id)));
				ops.extend(interface.iter().copied());
				out.extend(inst(o, &ops));
			}
			OP_EXECUTION_MODE if a.len() >= 5 && a[0] == ep && a[1] == EM_LOCAL_SIZE => {
				out.extend(inst(o, &[ep, EM_LOCAL_SIZE, x * y * z, 1, 1]));
			}
			OP_DECORATE if a.len() >= 3 && a[1] == DEC_BUILTIN && a[2] == BI_WORKGROUP_SIZE => {}
			OP_DECORATE if !a.is_empty() && moved(a[0]) => {}
			OP_DECORATE if !annotations.is_empty() => {
				out.extend_from_slice(&words[i..i + n]);
				out.extend(annotations.drain(..));
			}
			OP_TYPE_VECTOR if new_private && a.len() >= 3 && a[0] == v3 => {
				out.extend_from_slice(&words[i..i + n]);
				out.extend(inst(OP_TYPE_POINTER, &[private_ptr, SC_PRIVATE, v3]));
			}
			OP_VARIABLE if !in_fn && a.len() >= 3 && moved(a[1]) => {
				out.extend(inst(OP_VARIABLE, &[private_ptr, a[1], SC_PRIVATE]));
			}
			OP_FUNCTION => {
				entry_fn = a.len() >= 2 && a[1] == ep;
				out.extend_from_slice(&words[i..i + n]);
			}
			_ => {
				// the prologue: after the entry function's first label and its variables
				if entry_fn && !prologue_done && o != OP_LABEL && !(o == OP_VARIABLE && a.len() >= 3 && a[2] == SC_FUNCTION) {
					prologue_done = true;
					out.extend_from_slice(&prologue);
				}
				out.extend_from_slice(&words[i..i + n]);
			}
		}
		i += n;
	}
	out[3] = bound;
	out
}
