// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// 1D images as 2D images of height 1. WebGPU has no 1D arrays, and its 1D
// textures have one mip level and are neither rendered to nor compared, so
// the host makes every Vulkan 1D image a 2D texture (vk-host.ts makeTexture)
// and every 1D image type of a module becomes the 2D one here: vkd3d
// declares 1D-array storage images in pipelines it makes at start-up, and
// D3D11 and D3D12 have 1D textures with mips and layers.
//
// Coordinates (x) become (x, 0) and (x, layer) become (x, 0, layer); for
// sampling the second one is 0.5, the middle of the one row, so that a
// linear filter never leaves it whatever the address mode. A projective
// coordinate (x, q) becomes (x, q / 2, q). Gradients and offsets get a 0,
// and the size queries drop the height.

use crate::HashMap;

const OP_TYPE_INT: u32 = 21;
const OP_TYPE_FLOAT: u32 = 22;
const OP_TYPE_VECTOR: u32 = 23;
const OP_TYPE_IMAGE: u32 = 25;
const OP_TYPE_SAMPLED_IMAGE: u32 = 27;
const OP_TYPE_POINTER: u32 = 32;
const OP_CONSTANT: u32 = 43;
const OP_CONSTANT_COMPOSITE: u32 = 44;
const OP_FUNCTION: u32 = 54;
const OP_IMAGE_TEXEL_POINTER: u32 = 60;
const OP_COMPOSITE_CONSTRUCT: u32 = 80;
const OP_COMPOSITE_EXTRACT: u32 = 81;
const OP_IMAGE_WRITE: u32 = 99;
const OP_IMAGE_QUERY_SIZE_LOD: u32 = 103;
const OP_IMAGE_QUERY_SIZE: u32 = 104;
const OP_FMUL: u32 = 133;

/// The operands after the opcode of an instruction with an image and a
/// coordinate: (image, coordinate, image operands' mask, projective).
fn coordinate_op(o: u32) -> Option<(usize, usize, usize, bool)> {
	Some(match o {
		87 | 88 => (2, 3, 4, false),           // OpImageSample{Implicit,Explicit}Lod
		89 | 90 => (2, 3, 5, false),           // OpImageSampleDref{Implicit,Explicit}Lod
		91 | 92 => (2, 3, 4, true),            // OpImageSampleProj{Implicit,Explicit}Lod
		93 | 94 => (2, 3, 5, true),            // OpImageSampleProjDref{Implicit,Explicit}Lod
		95 | 98 => (2, 3, 4, false),           // OpImageFetch OpImageRead
		105 => (2, 3, usize::MAX, false),      // OpImageQueryLod
		OP_IMAGE_WRITE => (0, 1, 3, false),
		OP_IMAGE_TEXEL_POINTER => (2, 3, usize::MAX, false),
		_ => return None,
	})
}

/// The module's scalar and vector types and what this pass adds to them.
struct Types {
	bound: u32,
	scalars: HashMap<u32, u32>,        // type -> width: ints and floats
	floats: HashMap<u32, u32>,         // the float ones -> width
	vectors: HashMap<u32, (u32, u32)>, // type -> (component, count)
	added: Vec<u32>,                   // before the first function
	consts: HashMap<(u32, bool), u32>, // (scalar, half) -> constant 0 or 0.5
	offsets: HashMap<u32, u32>,        // constant offset -> (offset, 0)
}

impl Types {
	fn id(&mut self) -> u32 {
		self.bound += 1;
		self.bound - 1
	}
	fn vector(&mut self, c: u32, n: u32) -> u32 {
		if let Some(t) = self.vectors.iter().filter(|(_, &v)| v == (c, n)).map(|(&t, _)| t).min() {
			return t;
		}
		let t = self.id();
		inst(&mut self.added, OP_TYPE_VECTOR, &[t, c, n]);
		self.vectors.insert(t, (c, n));
		t
	}
	/// The scalar of a scalar or vector type, and whether it is a vector.
	fn scalar(&self, t: u32) -> Option<(u32, bool)> {
		if self.scalars.contains_key(&t) {
			return Some((t, false));
		}
		self.vectors.get(&t).map(|&(c, _)| (c, true))
	}
	fn constant(&mut self, t: u32, half: bool) -> u32 {
		if let Some(&c) = self.consts.get(&(t, half)) {
			return c;
		}
		let c = self.id();
		let bits = match (half, self.floats.get(&t)) {
			(false, _) => 0,
			(true, Some(16)) => 0x3800,
			(true, _) => 0x3f00_0000,
		};
		inst(&mut self.added, OP_CONSTANT, &[t, c, bits]);
		self.consts.insert((t, half), c);
		c
	}
}

fn inst(out: &mut Vec<u32>, op: u32, operands: &[u32]) {
	out.push(((operands.len() as u32 + 1) << 16) | op);
	out.extend_from_slice(operands);
}

pub fn lower_1d_images(mut words: Vec<u32>) -> Vec<u32> {
	let mut ty = Types {
		bound: words[3],
		scalars: HashMap::default(),
		floats: HashMap::default(),
		vectors: HashMap::default(),
		added: Vec::new(),
		consts: HashMap::default(),
		offsets: HashMap::default(),
	};
	// 1D images, their sampled images and pointers to them -> arrayed
	let mut images: HashMap<u32, bool> = HashMap::default();
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		if o == OP_FUNCTION {
			break;
		}
		let a = &mut words[i + 1..i + n];
		match o {
			OP_TYPE_INT if a[1] <= 32 => {
				ty.scalars.insert(a[0], a[1]);
			}
			OP_TYPE_FLOAT if a[1] <= 32 => {
				ty.scalars.insert(a[0], a[1]);
				ty.floats.insert(a[0], a[1]);
			}
			OP_TYPE_VECTOR => {
				ty.vectors.insert(a[0], (a[1], a[2]));
			}
			OP_TYPE_IMAGE if a[2] == 0 => {
				a[2] = 1;
				images.insert(a[0], a[4] != 0);
			}
			OP_TYPE_SAMPLED_IMAGE | OP_TYPE_POINTER => {
				if let Some(&arrayed) = images.get(&a[a.len() - 1]) {
					images.insert(a[0], arrayed);
				}
			}
			_ => {}
		}
		i += n;
	}
	if images.is_empty() {
		return words;
	}
	let mut val_ty: HashMap<u32, u32> = HashMap::default();
	let mut out: Vec<u32> = Vec::with_capacity(words.len() + 256);
	out.extend_from_slice(&words[..5]);
	let mut functions = None; // where the first function starts in `out`
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		if o == OP_FUNCTION && functions.is_none() {
			functions = Some(out.len());
		}
		if n >= 3 && crate::spirv::typed_result(o) {
			val_ty.insert(a[1], a[0]);
		}
		let arrayed = |x: u32| val_ty.get(&x).and_then(|t| images.get(t)).copied();
		if let Some((img, at, mask, proj)) = coordinate_op(o) {
			let coord = arrayed(a[img]).and_then(|l| Some((l, ty.scalar(*val_ty.get(&a[at])?)?)));
			if let Some((layered, (s, is_vector))) = coord {
				let mut e = a.to_vec();
				let mut x = a[at];
				if is_vector {
					x = ty.id();
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[s, x, a[at], 0]);
				}
				// sampled: the row's middle; fetched, read or written: row 0
				let sampled = matches!(o, 87..=94 | 105);
				let mut parts = vec![x, ty.constant(s, sampled)];
				if (layered || proj) && is_vector {
					let last = ty.id();
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[s, last, a[at], 1]);
					if proj {
						let y = ty.id();
						inst(&mut out, OP_FMUL, &[s, y, last, parts[1]]);
						parts[1] = y;
					}
					parts.push(last);
				}
				let t = ty.vector(s, parts.len() as u32);
				e[at] = ty.id();
				inst(&mut out, OP_COMPOSITE_CONSTRUCT, &[&[t, e[at]], &parts[..]].concat());
				if let Some(&m) = a.get(mask) {
					let mut k = mask + 1 + (m & 3).count_ones() as usize; // Bias, Lod
					let zero = |ty: &mut Types, out: &mut Vec<u32>, k: usize, constant: bool| -> Option<u32> {
						let (s, false) = ty.scalar(*val_ty.get(&a[k])?)? else { return None };
						let (z, t) = (ty.constant(s, false), ty.vector(s, 2));
						if constant {
							if let Some(&c) = ty.offsets.get(&a[k]) {
								return Some(c);
							}
						}
						let id = ty.id();
						if constant {
							ty.offsets.insert(a[k], id);
							inst(&mut ty.added, OP_CONSTANT_COMPOSITE, &[t, id, a[k], z]);
						} else {
							inst(out, OP_COMPOSITE_CONSTRUCT, &[t, id, a[k], z]);
						}
						Some(id)
					};
					if m & 4 != 0 {
						for k in [k, k + 1] {
							e[k] = zero(&mut ty, &mut out, k, false).unwrap_or(e[k]);
						}
						k += 2;
					}
					if m & 0x18 != 0 {
						e[k] = zero(&mut ty, &mut out, k, m & 8 != 0).unwrap_or(e[k]); // ConstOffset, Offset
					}
				}
				inst(&mut out, o, &e);
				i += n;
				continue;
			}
		}
		if matches!(o, OP_IMAGE_QUERY_SIZE | OP_IMAGE_QUERY_SIZE_LOD) {
			if let Some((layered, (s, _))) = arrayed(a[2]).and_then(|l| Some((l, ty.scalar(a[0])?))) {
				let t = ty.vector(s, if layered { 3 } else { 2 });
				let q = ty.id();
				let mut e = a.to_vec();
				(e[0], e[1]) = (t, q);
				inst(&mut out, o, &e);
				if layered {
					let (w, l) = (ty.id(), ty.id());
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[s, w, q, 0]);
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[s, l, q, 2]);
					inst(&mut out, OP_COMPOSITE_CONSTRUCT, &[a[0], a[1], w, l]);
				} else {
					inst(&mut out, OP_COMPOSITE_EXTRACT, &[a[0], a[1], q, 0]);
				}
				i += n;
				continue;
			}
		}
		out.extend_from_slice(&words[i..i + n]);
		i += n;
	}
	if let Some(at) = functions {
		out.splice(at..at, ty.added);
	}
	out[3] = ty.bound;
	out
}
