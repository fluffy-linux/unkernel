// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Image atomics on storage images (OpImageTexelPointer into an image that
// is not a texel buffer: UE 5.0's Lumen screen probe placement counts
// probes per screen tile with InterlockedAdd on an R32ui RWTexture2D). WGSL
// has no atomics on storage textures, and a read-modify-write is only right
// when no two invocations of a dispatch touch one texel. A compute stage's
// R32ui or R32i image (2D, 2D array or 3D, single-sampled) that the module
// uses with atomics becomes, at set S binding B, two bindings
// (vk/PROTOCOL.md, Amendments, "Image atomics"):
//
//   @binding(2B)     kw_ia_S_B_w: { w: array<u32 | i32> }  the texels of the
//                    bound view's subresource, rows `pitch` words apart,
//                    layers (or slices) `height` rows apart, and one word
//                    more where accesses outside the image go
//   @binding(2B + 1) kw_ia_S_B_p: { p: vec4<u32> }  uniform: pitch in words,
//                    width, height, layers (depth of a 3D image)
//
// The host copies the subresource into the words before each dispatch of
// such a pipeline and back into the image after it (vk-exec.ts
// imageWordsIn). Every access of the image in the module goes through the
// words: atomics are atomics on the texel's word, imageLoad reads it
// atomically ((w, 0, 0, 1) as Vulkan reads an R32 format), imageStore
// stores it atomically, imageSize reads the parameters. An access outside
// the image reads and writes the extra word (Vulkan leaves it undefined
// without robustness; it never reaches another texel). Not covered,
// refused with the image named: other formats, other dimensions,
// multisampled images, descriptor arrays of them, images passed to
// functions or chosen by a phi or select, other image operations, stages
// other than compute (a draw cannot copy inside its render pass).

use crate::{HashMap, HashSet};

const OP_NAME: u32 = 5;
const OP_MEMBER_NAME: u32 = 6;
const OP_ENTRY_POINT: u32 = 15;
const OP_TYPE_BOOL: u32 = 20;
const OP_TYPE_INT: u32 = 21;
const OP_TYPE_VECTOR: u32 = 23;
const OP_TYPE_IMAGE: u32 = 25;
const OP_TYPE_ARRAY: u32 = 28;
const OP_TYPE_RUNTIME_ARRAY: u32 = 29;
const OP_TYPE_STRUCT: u32 = 30;
const OP_TYPE_POINTER: u32 = 32;
const OP_TYPE_FUNCTION: u32 = 33;
const OP_CONSTANT: u32 = 43;
const OP_FUNCTION: u32 = 54;
const OP_FUNCTION_CALL: u32 = 57;
const OP_VARIABLE: u32 = 59;
const OP_IMAGE_TEXEL_POINTER: u32 = 60;
const OP_LOAD: u32 = 61;
const OP_ACCESS_CHAIN: u32 = 65;
const OP_IN_BOUNDS_ACCESS_CHAIN: u32 = 66;
const OP_DECORATE: u32 = 71;
const OP_MEMBER_DECORATE: u32 = 72;
const OP_COMPOSITE_CONSTRUCT: u32 = 80;
const OP_COMPOSITE_EXTRACT: u32 = 81;
const OP_COPY_OBJECT: u32 = 83;
const OP_IMAGE_READ: u32 = 98;
const OP_IMAGE_WRITE: u32 = 99;
const OP_IMAGE_QUERY_SIZE: u32 = 104;
const OP_BITCAST: u32 = 124;
const OP_IADD: u32 = 128;
const OP_IMUL: u32 = 132;
const OP_LOGICAL_AND: u32 = 167;
const OP_SELECT: u32 = 169;
const OP_ULESS_THAN: u32 = 176;
const OP_ATOMIC_LOAD: u32 = 227;
const OP_ATOMIC_STORE: u32 = 228;
const OP_PHI: u32 = 245;
const DEC_BLOCK: u32 = 2;
const DEC_ARRAY_STRIDE: u32 = 6;
const DEC_BINDING: u32 = 33;
const DEC_SET: u32 = 34;
const DEC_OFFSET: u32 = 35;
const SC_UNIFORM_CONSTANT: u32 = 0;
const SC_UNIFORM: u32 = 2;
const SC_IMAGE: u32 = 11;
const SC_STORAGE_BUFFER: u32 = 12;
const DIM_BUFFER: u32 = 5;

fn inst(out: &mut Vec<u32>, op: u32, operands: &[u32]) {
	out.push(((operands.len() as u32 + 1) << 16) | op);
	out.extend_from_slice(operands);
}

fn name(out: &mut Vec<u32>, op: u32, target: &[u32], s: &str) {
	let mut b = s.as_bytes().to_vec();
	b.push(0);
	while b.len() % 4 != 0 {
		b.push(0);
	}
	let mut ops = target.to_vec();
	ops.extend(b.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])));
	inst(out, op, &ops);
}

/// What the reflection needs after naga ran.
#[derive(Default)]
pub struct ImageWords {
	/// variable -> WGSL binding (split_combined_samplers keeps them)
	pub fixed: Vec<(u32, u32)>,
	/// (group, WGSL binding, "data" | "params") for the reflection
	pub reflect: Vec<(u32, u32, &'static str)>,
}

struct Var {
	var: u32,
	set: u32,
	binding: u32,
	signed: bool,
	coords: u32, // 2, or 3 (arrayed or 3D)
	data: u32,
	params: u32,
}

pub fn lower_image_atomics(words: Vec<u32>, compute: bool) -> Result<(Vec<u32>, ImageWords), String> {
	// Most modules have none: back before any map is made.
	let mut i = 5;
	let mut any = false;
	while i < words.len() && !any {
		let n = (words[i] >> 16) as usize;
		any = words[i] & 0xffff == OP_IMAGE_TEXEL_POINTER;
		i += n;
	}
	if !any {
		return Ok((words, ImageWords::default()));
	}
	let mut names: HashMap<u32, String> = HashMap::default();
	let mut images: HashMap<u32, (u32, u32, u32, u32, u32)> = HashMap::default(); // type -> (sampled type, dim, arrayed, ms, format)
	let mut ptrs: HashMap<u32, (u32, u32)> = HashMap::default(); // pointer -> (class, pointee)
	let mut arrays: HashMap<u32, u32> = HashMap::default(); // array type -> element
	let mut ints: HashMap<u32, (u32, bool)> = HashMap::default();
	let mut vecs: HashMap<u32, (u32, u32)> = HashMap::default();
	let mut bool_ty = None;
	let mut set_of: HashMap<u32, u32> = HashMap::default();
	let mut binding_of: HashMap<u32, u32> = HashMap::default();
	let mut var_ty: HashMap<u32, u32> = HashMap::default(); // variable -> its pointer type
	let mut chain_base: HashMap<u32, u32> = HashMap::default();
	let mut val_ty: HashMap<u32, u32> = HashMap::default();
	let mut atomic_vars: Vec<u32> = Vec::new();
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		match o {
			OP_NAME if !a.is_empty() => {
				names.insert(a[0], crate::spirv::read_string_pub(&a[1..]));
			}
			OP_TYPE_BOOL => bool_ty = Some(a[0]),
			OP_TYPE_INT if a.len() >= 3 => {
				ints.insert(a[0], (a[1], a[2] != 0));
			}
			OP_TYPE_VECTOR if a.len() >= 3 => {
				vecs.insert(a[0], (a[1], a[2]));
			}
			OP_TYPE_IMAGE if a.len() >= 8 => {
				images.insert(a[0], (a[1], a[2], a[4], a[5], a[7]));
			}
			OP_TYPE_ARRAY | OP_TYPE_RUNTIME_ARRAY if a.len() >= 2 => {
				arrays.insert(a[0], a[1]);
			}
			OP_TYPE_POINTER if a.len() >= 3 => {
				ptrs.insert(a[0], (a[1], a[2]));
			}
			OP_DECORATE if a.len() >= 3 && a[1] == DEC_SET => {
				set_of.insert(a[0], a[2]);
			}
			OP_DECORATE if a.len() >= 3 && a[1] == DEC_BINDING => {
				binding_of.insert(a[0], a[2]);
			}
			OP_VARIABLE if a.len() >= 3 => {
				var_ty.insert(a[1], a[0]);
				val_ty.insert(a[1], a[0]);
			}
			OP_ACCESS_CHAIN | OP_IN_BOUNDS_ACCESS_CHAIN if a.len() >= 3 => {
				chain_base.insert(a[1], a[2]);
				val_ty.insert(a[1], a[0]);
			}
			OP_IMAGE_TEXEL_POINTER if a.len() >= 5 => {
				let mut v = a[2];
				while let Some(&b) = chain_base.get(&v) {
					v = b;
				}
				if !atomic_vars.contains(&v) {
					atomic_vars.push(v);
				}
				val_ty.insert(a[1], a[0]);
			}
			_ => {
				if n >= 3 && !(19..=39).contains(&o) && !matches!(o, 2..=17 | 56 | 62..=64 | 71..=75 | 99 | 224 | 225 | 228 | 246..=257 | 317 | 331 | 332 | 400) {
					val_ty.insert(a[1], a[0]);
				}
			}
		}
		i += n;
	}
	let at = |v: u32| {
		let nm = names.get(&v).filter(|s| !s.is_empty()).map(|s| format!("`{}` ", s)).unwrap_or_default();
		format!("{}at set {} binding {}", nm, set_of.get(&v).copied().unwrap_or(0), binding_of.get(&v).copied().unwrap_or(0))
	};
	let mut vs: Vec<Var> = Vec::new();
	for &v in &atomic_vars {
		let Some(&(class, pointee)) = var_ty.get(&v).and_then(|p| ptrs.get(p)) else {
			return Err(format!("image atomics through a pointer that is not an image variable (id {})", v));
		};
		if class != SC_UNIFORM_CONSTANT {
			return Err(format!("image atomics on an image in storage class {} are not supported", class));
		}
		if arrays.contains_key(&pointee) {
			return Err(format!("image atomics on a descriptor array of storage images {} are not supported", at(v)));
		}
		let Some(&(st, dim, arrayed, ms, format)) = images.get(&pointee) else {
			return Err(format!("image atomics on {} that is not an image", at(v)));
		};
		if dim == DIM_BUFFER {
			continue; // texel.rs
		}
		let fname = match format {
			33 => "R32ui",
			24 => "R32i",
			0 => "Unknown",
			3 => "R32f",
			_ => "",
		};
		let fname = if fname.is_empty() { format!("format {}", format) } else { fname.to_string() };
		let dname = match (dim, arrayed) {
			(0, _) => "1D",
			(1, 0) => "2D",
			(1, _) => "2D array",
			(2, _) => "3D",
			(3, _) => "Cube",
			_ => "other",
		};
		let what = format!("image atomics on storage image {}", {
			let nm = names.get(&v).filter(|s| !s.is_empty()).map(|s| format!("`{}` ", s)).unwrap_or_default();
			format!("{}({} {}) at set {} binding {}", nm, dname, fname, set_of.get(&v).copied().unwrap_or(0), binding_of.get(&v).copied().unwrap_or(0))
		});
		if !compute {
			return Err(format!("{}: only compute stages are supported (WebGPU has no atomics on storage textures, and a draw cannot copy the image aside)", what));
		}
		if format != 33 && format != 24 {
			return Err(format!("{}: only R32ui and R32i are supported (WebGPU has no atomics on storage textures)", what));
		}
		if !((dim == 1) || (dim == 2 && arrayed == 0)) || ms != 0 {
			return Err(format!("{}: only single-sampled 2D, 2D array and 3D images are supported (WebGPU has no atomics on storage textures)", what));
		}
		match ints.get(&st) {
			Some(&(32, s)) if s == (format == 24) => {}
			_ => return Err(format!("{}: a sampled type that does not match the format", what)),
		}
		vs.push(Var { var: v, set: set_of.get(&v).copied().unwrap_or(0), binding: binding_of.get(&v).copied().unwrap_or(0), signed: format == 24, coords: if dim == 2 || arrayed != 0 { 3 } else { 2 }, data: 0, params: 0 });
	}
	if vs.is_empty() {
		return Ok((words, ImageWords::default()));
	}
	let var_index: HashMap<u32, usize> = vs.iter().enumerate().map(|(k, t)| (t.var, k)).collect();
	let img_ptr_types: HashSet<u32> = vs.iter().map(|t| var_ty[&t.var]).collect();

	// Values that are one of these images (loads of the variable, copies),
	// and the uses this pass does not take.
	let mut alias: HashMap<u32, usize> = HashMap::default();
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		match o {
			OP_TYPE_FUNCTION if a[1..].iter().any(|t| img_ptr_types.contains(t)) => {
				if let Some(t) = vs.iter().find(|t| a[1..].contains(&var_ty[&t.var])) {
					return Err(format!("image atomics on storage image {}: the image passed to a function is not supported", at(t.var)));
				}
			}
			OP_LOAD if a.len() >= 3 => {
				if let Some(&k) = var_index.get(&a[2]) {
					alias.insert(a[1], k);
				}
			}
			OP_COPY_OBJECT if a.len() >= 3 => {
				if let Some(&k) = alias.get(&a[2]) {
					alias.insert(a[1], k);
				}
			}
			OP_PHI | OP_SELECT | OP_FUNCTION_CALL => {
				let from = if o == OP_FUNCTION_CALL { 3 } else { 2 };
				if let Some(x) = a.get(from..).and_then(|r| r.iter().find(|x| alias.contains_key(x) || var_index.contains_key(x))) {
					let k = alias.get(x).or_else(|| var_index.get(x)).copied().unwrap_or(0);
					return Err(format!("image atomics on storage image {}: the image used by opcode {} (a phi, select or call) is not supported", at(vs[k].var), o));
				}
			}
			_ => {}
		}
		i += n;
	}

	let mut bound = words[3];
	let mut id = || {
		bound += 1;
		bound - 1
	};
	// The scalar types the words and the index need: the module's own where it has them.
	let find_int = |s: bool| ints.iter().filter(|(_, &(w, sg))| w == 32 && sg == s).map(|(&k, _)| k).min();
	let mut types: Vec<u32> = Vec::new();
	let t_uint = match find_int(false) {
		Some(t) => t,
		None => {
			let t = id();
			inst(&mut types, OP_TYPE_INT, &[t, 32, 0]);
			t
		}
	};
	let any_signed = vs.iter().any(|t| t.signed);
	let t_int = match (any_signed, find_int(true)) {
		(false, _) => 0,
		(true, Some(t)) => t,
		(true, None) => {
			let t = id();
			inst(&mut types, OP_TYPE_INT, &[t, 32, 1]);
			t
		}
	};
	let t_bool = match bool_ty {
		Some(t) => t,
		None => {
			let t = id();
			inst(&mut types, OP_TYPE_BOOL, &[t]);
			t
		}
	};
	let find_vec = |c: u32, n: u32| vecs.iter().filter(|(_, &(cc, nn))| cc == c && nn == n).map(|(&k, _)| k).min();
	let vec_of = |types: &mut Vec<u32>, id: &mut dyn FnMut() -> u32, c: u32, n: u32, new: &mut Vec<(u32, u32, u32)>| -> u32 {
		if let Some(t) = find_vec(c, n).or_else(|| new.iter().find(|x| x.1 == c && x.2 == n).map(|x| x.0)) {
			return t;
		}
		let t = id();
		inst(types, OP_TYPE_VECTOR, &[t, c, n]);
		new.push((t, c, n));
		t
	};
	let mut new_vecs: Vec<(u32, u32, u32)> = Vec::new();
	let t_uvec4 = vec_of(&mut types, &mut id, t_uint, 4, &mut new_vecs);
	let t_uvec2 = vec_of(&mut types, &mut id, t_uint, 2, &mut new_vecs);
	let t_uvec3 = vec_of(&mut types, &mut id, t_uint, 3, &mut new_vecs);
	let (c0, c1) = (id(), id());
	inst(&mut types, OP_CONSTANT, &[t_uint, c0, 0]);
	inst(&mut types, OP_CONSTANT, &[t_uint, c1, 1]);
	let (t_params, p_params, p_uvec4) = (id(), id(), id());
	inst(&mut types, OP_TYPE_STRUCT, &[t_params, t_uvec4]);
	inst(&mut types, OP_TYPE_POINTER, &[p_params, SC_UNIFORM, t_params]);
	inst(&mut types, OP_TYPE_POINTER, &[p_uvec4, SC_UNIFORM, t_uvec4]);
	let (t_rarr_u, t_words_u, p_words_u, p_word_u) = (id(), id(), id(), id());
	inst(&mut types, OP_TYPE_RUNTIME_ARRAY, &[t_rarr_u, t_uint]);
	inst(&mut types, OP_TYPE_STRUCT, &[t_words_u, t_rarr_u]);
	inst(&mut types, OP_TYPE_POINTER, &[p_words_u, SC_STORAGE_BUFFER, t_words_u]);
	inst(&mut types, OP_TYPE_POINTER, &[p_word_u, SC_STORAGE_BUFFER, t_uint]);
	let (t_rarr_i, t_words_i, p_words_i, p_word_i) = (id(), id(), id(), id());
	if any_signed {
		inst(&mut types, OP_TYPE_RUNTIME_ARRAY, &[t_rarr_i, t_int]);
		inst(&mut types, OP_TYPE_STRUCT, &[t_words_i, t_rarr_i]);
		inst(&mut types, OP_TYPE_POINTER, &[p_words_i, SC_STORAGE_BUFFER, t_words_i]);
		inst(&mut types, OP_TYPE_POINTER, &[p_word_i, SC_STORAGE_BUFFER, t_int]);
	}
	let mut names_out: Vec<u32> = Vec::new();
	let mut decos: Vec<u32> = Vec::new();
	name(&mut names_out, OP_NAME, &[t_params], "kw_image_params");
	name(&mut names_out, OP_MEMBER_NAME, &[t_params, 0], "p");
	name(&mut names_out, OP_NAME, &[t_words_u], "kw_image_words");
	name(&mut names_out, OP_MEMBER_NAME, &[t_words_u, 0], "w");
	inst(&mut decos, OP_DECORATE, &[t_params, DEC_BLOCK]);
	inst(&mut decos, OP_MEMBER_DECORATE, &[t_params, 0, DEC_OFFSET, 0]);
	inst(&mut decos, OP_DECORATE, &[t_rarr_u, DEC_ARRAY_STRIDE, 4]);
	inst(&mut decos, OP_DECORATE, &[t_words_u, DEC_BLOCK]);
	inst(&mut decos, OP_MEMBER_DECORATE, &[t_words_u, 0, DEC_OFFSET, 0]);
	if any_signed {
		name(&mut names_out, OP_NAME, &[t_words_i], "kw_image_words_i");
		name(&mut names_out, OP_MEMBER_NAME, &[t_words_i, 0], "w");
		inst(&mut decos, OP_DECORATE, &[t_rarr_i, DEC_ARRAY_STRIDE, 4]);
		inst(&mut decos, OP_DECORATE, &[t_words_i, DEC_BLOCK]);
		inst(&mut decos, OP_MEMBER_DECORATE, &[t_words_i, 0, DEC_OFFSET, 0]);
	}
	let mut res = ImageWords::default();
	for t in vs.iter_mut() {
		t.data = id();
		t.params = id();
		let base = format!("kw_ia_{}_{}", t.set, t.binding);
		name(&mut names_out, OP_NAME, &[t.data], &format!("{}_w", base));
		name(&mut names_out, OP_NAME, &[t.params], &format!("{}_p", base));
		for v in [t.data, t.params] {
			inst(&mut decos, OP_DECORATE, &[v, DEC_SET, t.set]);
			inst(&mut decos, OP_DECORATE, &[v, DEC_BINDING, t.binding]);
		}
		inst(&mut types, OP_VARIABLE, &[if t.signed { p_words_i } else { p_words_u }, t.data, SC_STORAGE_BUFFER]);
		inst(&mut types, OP_VARIABLE, &[p_params, t.params, SC_UNIFORM]);
		res.fixed.push((t.data, 2 * t.binding));
		res.fixed.push((t.params, 2 * t.binding + 1));
		res.reflect.push((t.set, 2 * t.binding, "data"));
		res.reflect.push((t.set, 2 * t.binding + 1, "params"));
	}

	// Removed: the variables, the Image-class pointers (texel.rs lowered
	// texel buffers' before), and what names or decorates the variables.
	let mut gone: HashSet<u32> = HashSet::default();
	gone.extend(var_index.keys());
	gone.extend(ptrs.iter().filter(|(_, &(sc, _))| sc == SC_IMAGE).map(|(&p, _)| p));

	// The texel's word index of a coordinate: (z * height + y) * pitch + x,
	// or the word past the image when outside it.
	let index = |out: &mut Vec<u32>, id: &mut dyn FnMut() -> u32, t: &Var, coord: u32| -> u32 {
		let cty = val_ty.get(&coord).copied().unwrap_or(0);
		let (cc, cn) = vecs.get(&cty).copied().unwrap_or((cty, 1));
		let signed = ints.get(&cc).map_or(true, |x| x.1);
		let uty = match cn {
			2 => t_uvec2,
			3 => t_uvec3,
			4 => t_uvec4,
			_ => t_uint,
		};
		let cu = if signed {
			let x = id();
			inst(out, OP_BITCAST, &[uty, x, coord]);
			x
		} else {
			coord
		};
		let comp = |out: &mut Vec<u32>, id: &mut dyn FnMut() -> u32, src: u32, ty: u32, k: u32, n: u32| -> u32 {
			if n == 1 {
				return src;
			}
			let x = id();
			inst(out, OP_COMPOSITE_EXTRACT, &[ty, x, src, k]);
			x
		};
		let x = comp(out, id, cu, t_uint, 0, cn);
		let y = if cn >= 2 { comp(out, id, cu, t_uint, 1, cn) } else { c0 };
		let z = if t.coords == 3 && cn >= 3 { comp(out, id, cu, t_uint, 2, cn) } else { c0 };
		let (pp, pv) = (id(), id());
		inst(out, OP_ACCESS_CHAIN, &[p_uvec4, pp, t.params, c0]);
		inst(out, OP_LOAD, &[t_uvec4, pv, pp]);
		let (pitch, w, h, d) = (id(), id(), id(), id());
		inst(out, OP_COMPOSITE_EXTRACT, &[t_uint, pitch, pv, 0]);
		inst(out, OP_COMPOSITE_EXTRACT, &[t_uint, w, pv, 1]);
		inst(out, OP_COMPOSITE_EXTRACT, &[t_uint, h, pv, 2]);
		inst(out, OP_COMPOSITE_EXTRACT, &[t_uint, d, pv, 3]);
		let (bx, by, bz, bxy, b) = (id(), id(), id(), id(), id());
		inst(out, OP_ULESS_THAN, &[t_bool, bx, x, w]);
		inst(out, OP_ULESS_THAN, &[t_bool, by, y, h]);
		inst(out, OP_ULESS_THAN, &[t_bool, bz, z, d]);
		inst(out, OP_LOGICAL_AND, &[t_bool, bxy, bx, by]);
		inst(out, OP_LOGICAL_AND, &[t_bool, b, bxy, bz]);
		let (zh, zhy, row, ix, hd, past, r) = (id(), id(), id(), id(), id(), id(), id());
		inst(out, OP_IMUL, &[t_uint, zh, z, h]);
		inst(out, OP_IADD, &[t_uint, zhy, zh, y]);
		inst(out, OP_IMUL, &[t_uint, row, zhy, pitch]);
		inst(out, OP_IADD, &[t_uint, ix, row, x]);
		inst(out, OP_IMUL, &[t_uint, hd, h, d]);
		inst(out, OP_IMUL, &[t_uint, past, hd, pitch]);
		inst(out, OP_SELECT, &[t_uint, r, b, ix, past]);
		r
	};
	let word_ptr = |t: &Var| if t.signed { (p_word_i, t_int) } else { (p_word_u, t_uint) };

	// Constants 0 and 1 of the result component types imageLoad builds (w, 0, 0, 1) of.
	let mut consts: HashMap<u32, (u32, u32)> = HashMap::default();
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		if o == OP_IMAGE_READ && a.len() >= 3 && alias.contains_key(&a[2]) {
			let ck = vecs.get(&a[0]).map_or(a[0], |v| v.0);
			if !consts.contains_key(&ck) {
				let (z, one) = (id(), id());
				inst(&mut types, OP_CONSTANT, &[ck, z, 0]);
				inst(&mut types, OP_CONSTANT, &[ck, one, 1]);
				consts.insert(ck, (z, one));
			}
		}
		i += n;
	}

	let mut out: Vec<u32> = Vec::with_capacity(words.len() + names_out.len() + decos.len() + types.len() + 1024);
	out.extend_from_slice(&words[..5]);
	let (mut names_done, mut decos_done, mut types_done) = (false, false, false);
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		let annotation = matches!(o, 71..=75 | 332 | 5632 | 5633);
		let global = (19..=39).contains(&o) || (41..=52).contains(&o) || o == OP_VARIABLE || o == OP_FUNCTION || o == 1;
		if !names_done && (annotation || global || o == 331) {
			names_done = true;
			out.extend_from_slice(&names_out);
		}
		if !decos_done && global {
			decos_done = true;
			out.extend_from_slice(&decos);
		}
		if !types_done && o == OP_FUNCTION {
			types_done = true;
			out.extend_from_slice(&types);
		}
		match o {
			OP_ENTRY_POINT => {
				let name_end = crate::spirv::entry_interface(a);
				let mut ops: Vec<u32> = a[..name_end].to_vec();
				ops.extend(a[name_end..].iter().filter(|x| !gone.contains(x)));
				inst(&mut out, o, &ops);
			}
			OP_NAME | OP_MEMBER_NAME | 71..=75 | 332 | 5632 | 5633 if !a.is_empty() && gone.contains(&a[0]) => {}
			OP_TYPE_POINTER if gone.contains(&a[0]) => {}
			OP_VARIABLE if gone.contains(&a[1]) => {}
			OP_LOAD if var_index.contains_key(&a[2]) => {}
			OP_COPY_OBJECT if alias.contains_key(&a[1]) => {}
			OP_IMAGE_TEXEL_POINTER if var_index.contains_key(&a[2]) => {
				let t = &vs[var_index[&a[2]]];
				let ix = index(&mut out, &mut id, t, a[3]);
				inst(&mut out, OP_ACCESS_CHAIN, &[word_ptr(t).0, a[1], t.data, c0, ix]);
			}
			OP_IMAGE_READ if alias.contains_key(&a[2]) => {
				let t = &vs[alias[&a[2]]];
				let ix = index(&mut out, &mut id, t, a[3]);
				let (pw, w) = (id(), id());
				let (pty, ety) = word_ptr(t);
				inst(&mut out, OP_ACCESS_CHAIN, &[pty, pw, t.data, c0, ix]);
				inst(&mut out, OP_ATOMIC_LOAD, &[ety, w, pw, c1, c0]);
				let ck = vecs.get(&a[0]).map_or(a[0], |v| v.0);
				let wv = if ck == ety {
					w
				} else {
					let x = id();
					inst(&mut out, OP_BITCAST, &[ck, x, w]);
					x
				};
				let (z, one) = consts[&ck];
				match vecs.get(&a[0]) {
					Some(&(_, m)) => {
						let mut ops = vec![a[0], a[1], wv];
						ops.extend([z, z, one].iter().take(m as usize - 1));
						inst(&mut out, OP_COMPOSITE_CONSTRUCT, &ops);
					}
					None => inst(&mut out, OP_COPY_OBJECT, &[a[0], a[1], wv]),
				}
			}
			OP_IMAGE_WRITE if alias.contains_key(&a[0]) => {
				let t = &vs[alias[&a[0]]];
				let ix = index(&mut out, &mut id, t, a[1]);
				let (pty, ety) = word_ptr(t);
				let tty = val_ty.get(&a[2]).copied().unwrap_or(0);
				let (tc, tn) = vecs.get(&tty).copied().unwrap_or((tty, 1));
				let x0 = if tn > 1 {
					let x = id();
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[tc, x, a[2], 0]);
					x
				} else {
					a[2]
				};
				let xb = if tc == ety {
					x0
				} else {
					let x = id();
					inst(&mut out, OP_BITCAST, &[ety, x, x0]);
					x
				};
				let pw = id();
				inst(&mut out, OP_ACCESS_CHAIN, &[pty, pw, t.data, c0, ix]);
				inst(&mut out, OP_ATOMIC_STORE, &[pw, c1, c0, xb]);
			}
			OP_IMAGE_QUERY_SIZE if alias.contains_key(&a[2]) => {
				let t = &vs[alias[&a[2]]];
				let (pp, pv) = (id(), id());
				inst(&mut out, OP_ACCESS_CHAIN, &[p_uvec4, pp, t.params, c0]);
				inst(&mut out, OP_LOAD, &[t_uvec4, pv, pp]);
				let (ck, m) = vecs.get(&a[0]).copied().unwrap_or((a[0], 1));
				let mut comps = Vec::new();
				for k in 0..m {
					let x = id();
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[t_uint, x, pv, k + 1]);
					if ck == t_uint {
						comps.push(x);
					} else {
						let y = id();
						inst(&mut out, OP_BITCAST, &[ck, y, x]);
						comps.push(y);
					}
				}
				if m == 1 {
					inst(&mut out, OP_COPY_OBJECT, &[a[0], a[1], comps[0]]);
				} else {
					let mut ops = vec![a[0], a[1]];
					ops.extend(comps);
					inst(&mut out, OP_COMPOSITE_CONSTRUCT, &ops);
				}
			}
			_ if a.len() >= 3 && n >= 3 && (alias.contains_key(&a[2]) || (o == OP_IMAGE_WRITE && alias.contains_key(&a[0]))) => {
				let k = alias.get(&a[2]).copied().unwrap_or(0);
				return Err(format!(
					"image atomics on storage image {}: only atomics, imageLoad, imageStore and imageSize are supported on it (opcode {})",
					at(vs[k].var),
					o
				));
			}
			_ => out.extend_from_slice(&words[i..i + n]),
		}
		i += n;
	}
	if !types_done {
		return Err("SPIR-V: no function".into());
	}
	out[3] = bound;
	Ok((out, res))
}
