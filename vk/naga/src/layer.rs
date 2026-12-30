// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Layered rendering (.agents/vk.md, "Layered rendering"). WebGPU renders
// to one layer per render pass and has no gl_Layer, so the host draws a
// layered pass once per layer, each with the pipeline constant
// `kwvk_layer` (a WGSL override) set to that layer:
//
//   - a fragment stage that reads gl_Layer (BuiltIn Layer, an Input naga
//     refuses) reads kwvk_layer: the SPIR-V pass fragment_layer_input
//     makes the input a Private variable named kwvk_layer_in, and
//     store_layer_input stores the override into it first thing in the
//     entry point. Without a stage that writes the layer, the host leaves
//     the override at 0, Vulkan's layer then.
//   - a vertex stage whose output at opts layerOut (a location) is the
//     layer that a pass-through geometry stage the host dropped wrote to
//     gl_Layer (UE's WriteToSliceGS): cull_other_layers moves every
//     vertex whose layer is not kwvk_layer outside the clip volume, so
//     each pass rasterizes only its layer's primitives (exact when a
//     primitive's vertices agree on the layer, as Vulkan's undefined
//     otherwise allows).

use naga::{Binding, BuiltIn, Expression, Handle, Literal, Module, ScalarKind, Span, Statement, TypeInner};

pub const OVERRIDE: &str = "kwvk_layer";
const INPUT_NAME: &str = "kwvk_layer_in";

const OP_NAME: u32 = 5;
const OP_ENTRY_POINT: u32 = 15;
const OP_TYPE_POINTER: u32 = 32;
const OP_VARIABLE: u32 = 59;
const OP_DECORATE: u32 = 71;
const OP_MEMBER_DECORATE: u32 = 72;
const OP_DECORATE_ID: u32 = 332;
const OP_DECORATE_STRING: u32 = 5632;
const OP_MEMBER_DECORATE_STRING: u32 = 5633;
const DEC_BUILTIN: u32 = 11;

fn inst(op: u32, operands: &[u32]) -> impl Iterator<Item = u32> + '_ {
	std::iter::once(((operands.len() as u32 + 1) << 16) | op).chain(operands.iter().copied())
}

fn string_words(s: &str) -> Vec<u32> {
	let mut b = s.as_bytes().to_vec();
	b.push(0);
	while b.len() % 4 != 0 {
		b.push(0);
	}
	b.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

fn string_len(w: &[u32]) -> usize {
	w.iter().position(|x| x.to_le_bytes().contains(&0)).map(|p| p + 1).unwrap_or(w.len())
}

// gl_Layer inputs (BuiltIn Layer on an Input variable) become Private
// variables named kwvk_layer_in, out of the entry points' interfaces and
// with no decorations. Returns whether there was one.
pub fn fragment_layer_input(words: Vec<u32>) -> (Vec<u32>, bool) {
	const BI_LAYER: u32 = 9;
	const SC_INPUT: u32 = 1;
	const SC_PRIVATE: u32 = 6;
	let mut layer_ids: Vec<u32> = Vec::new();
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let a = &words[i + 1..i + n];
		if words[i] & 0xffff == OP_DECORATE && a.len() >= 3 && a[1] == DEC_BUILTIN && a[2] == BI_LAYER {
			layer_ids.push(a[0]);
		}
		i += n.max(1);
	}
	if layer_ids.is_empty() {
		return (words, false);
	}
	// the Input variables among them, by their pointer type
	let mut vars: Vec<(u32, u32)> = Vec::new(); // (variable, Input pointer type)
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let a = &words[i + 1..i + n];
		if words[i] & 0xffff == OP_VARIABLE && a.len() >= 3 && a[2] == SC_INPUT && layer_ids.contains(&a[1]) {
			vars.push((a[1], a[0]));
		}
		i += n.max(1);
	}
	if vars.is_empty() {
		return (words, false);
	}
	let is_var = |id: u32| vars.iter().any(|v| v.0 == id);
	let mut bound = words[3];
	let mut private_ptr: crate::HashMap<u32, u32> = crate::HashMap::default(); // Input pointer type -> Private one
	let mut out: Vec<u32> = Vec::with_capacity(words.len() + 16);
	out.extend_from_slice(&words[..5]);
	let mut named = false;
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let o = words[i] & 0xffff;
		let a = &words[i + 1..i + n];
		match o {
			OP_ENTRY_POINT if a.len() >= 3 => {
				let s = string_len(&a[2..]);
				let mut ops: Vec<u32> = a[..2 + s].to_vec();
				ops.extend(a[2 + s..].iter().copied().filter(|&id| !is_var(id)));
				out.extend(inst(o, &ops));
			}
			OP_NAME if a.len() >= 1 && is_var(a[0]) => {}
			OP_DECORATE | OP_DECORATE_ID | OP_DECORATE_STRING if a.len() >= 1 && is_var(a[0]) => {}
			OP_TYPE_POINTER if a.len() >= 3 && vars.iter().any(|v| v.1 == a[0]) => {
				out.extend_from_slice(&words[i..i + n]);
				let p = bound;
				bound += 1;
				out.extend(inst(OP_TYPE_POINTER, &[p, SC_PRIVATE, a[2]]));
				private_ptr.insert(a[0], p);
			}
			OP_VARIABLE if a.len() >= 3 && is_var(a[1]) => {
				out.extend(inst(OP_VARIABLE, &[private_ptr[&a[0]], a[1], SC_PRIVATE]));
			}
			_ => {
				// the name goes with the debug names, before the first annotation
				if !named && matches!(o, OP_DECORATE | OP_MEMBER_DECORATE | OP_DECORATE_ID | OP_DECORATE_STRING | OP_MEMBER_DECORATE_STRING) {
					named = true;
					for &(v, _) in &vars {
						let mut ops = vec![v];
						ops.extend(string_words(INPUT_NAME));
						out.extend(inst(OP_NAME, &ops));
					}
				}
				out.extend_from_slice(&words[i..i + n]);
			}
		}
		i += n.max(1);
	}
	out[3] = bound;
	(out, true)
}

/// The override `kwvk_layer: u32 = 0u`, added once.
fn layer_override(module: &mut Module) -> Handle<naga::Override> {
	if let Some((h, _)) = module.overrides.iter().find(|(_, o)| o.name.as_deref() == Some(OVERRIDE)) {
		return h;
	}
	let u32_ty = module.types.insert(naga::Type { name: None, inner: TypeInner::Scalar(naga::Scalar::U32) }, Span::UNDEFINED);
	let init = module.global_expressions.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);
	module.overrides.append(naga::Override { name: Some(OVERRIDE.into()), id: None, ty: u32_ty, init: Some(init) }, Span::UNDEFINED)
}

// kwvk_layer_in (fragment_layer_input) gets kwvk_layer at the start of
// the entry point. Returns whether the module reads it.
pub fn store_layer_input(module: &mut Module) -> Result<bool, String> {
	let Some((gv, var)) = module.global_variables.iter().find(|(_, g)| g.name.as_deref() == Some(INPUT_NAME)).map(|(h, g)| (h, g.clone())) else {
		return Ok(false);
	};
	let kind = match module.types[var.ty].inner {
		TypeInner::Scalar(s) if s.width == 4 && matches!(s.kind, ScalarKind::Uint | ScalarKind::Sint) => s.kind,
		_ => return Err("gl_Layer is not a 32-bit integer".into()),
	};
	let ov = layer_override(module);
	let Some(ep) = module.entry_points.first_mut() else { return Ok(false) };
	let f = &mut ep.function;
	let p = f.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED);
	let mut v = f.expressions.append(Expression::Override(ov), Span::UNDEFINED);
	let mut pre: Vec<Statement> = Vec::new();
	if kind == ScalarKind::Sint {
		let c = f.expressions.append(Expression::As { expr: v, kind: ScalarKind::Sint, convert: None }, Span::UNDEFINED);
		pre.push(Statement::Emit(naga::Range::new_from_bounds(c, c)));
		v = c;
	}
	pre.push(Statement::Store { pointer: p, value: v });
	let mut body = std::mem::take(&mut f.body);
	let mut nb = naga::Block::new();
	for s in pre {
		nb.push(s, Span::UNDEFINED);
	}
	nb.append(&mut body);
	f.body = nb;
	Ok(true)
}

// The vertex entry point's output at `location` is the layer: at every
// return, a vertex whose layer is not kwvk_layer gets the position
// (-2, -2, -2, 1), outside the clip volume.
pub fn cull_other_layers(module: &mut Module, location: u32) -> Result<(), String> {
	let ov = layer_override(module);
	let Some(ep) = module.entry_points.first_mut() else { return Err("no entry point".into()) };
	let Some(res) = ep.function.result.as_ref() else { return Err(format!("layerOut: the vertex stage has no output at location {}", location)) };
	let TypeInner::Struct { members, .. } = &module.types[res.ty].inner else {
		return Err(format!("layerOut: the vertex stage has no output at location {}", location));
	};
	let li = members.iter().position(|m| matches!(m.binding, Some(Binding::Location { location: l, .. }) if l == location));
	let pi = members.iter().position(|m| matches!(m.binding, Some(Binding::BuiltIn(BuiltIn::Position { .. }))));
	let (Some(li), Some(pi)) = (li, pi) else {
		return Err(format!("layerOut: the vertex stage has no position or no output at location {}", location));
	};
	let lkind = match module.types[members[li].ty].inner {
		TypeInner::Scalar(s) if s.width == 4 && matches!(s.kind, ScalarKind::Uint | ScalarKind::Sint) => s.kind,
		_ => return Err(format!("layerOut: the vertex output at location {} is not a 32-bit integer", location)),
	};
	let pos_ty = members[pi].ty;
	let n = members.len();
	let res_ty = res.ty;
	let f = &mut ep.function;
	let mut body = std::mem::take(&mut f.body);
	let mut done = 0;
	rewrite_returns(&mut body, &mut |value, out: &mut naga::Block| {
		let e = &mut f.expressions;
		let ovx = e.append(Expression::Override(ov), Span::UNDEFINED);
		let lits: Vec<Handle<Expression>> = [-2.0f32, -2.0, -2.0, 1.0].iter().map(|&x| e.append(Expression::Literal(Literal::F32(x)), Span::UNDEFINED)).collect();
		let start = e.append(Expression::AccessIndex { base: value, index: li as u32 }, Span::UNDEFINED);
		let mut layer = start;
		if lkind == ScalarKind::Sint {
			layer = e.append(Expression::As { expr: layer, kind: ScalarKind::Uint, convert: None }, Span::UNDEFINED);
		}
		let cmp = e.append(Expression::Binary { op: naga::BinaryOperator::NotEqual, left: layer, right: ovx }, Span::UNDEFINED);
		let pos = e.append(Expression::AccessIndex { base: value, index: pi as u32 }, Span::UNDEFINED);
		let away = e.append(Expression::Compose { ty: pos_ty, components: lits }, Span::UNDEFINED);
		let sel = e.append(Expression::Select { condition: cmp, accept: away, reject: pos }, Span::UNDEFINED);
		let mut comps = Vec::with_capacity(n);
		for j in 0..n {
			comps.push(if j == pi { sel } else { e.append(Expression::AccessIndex { base: value, index: j as u32 }, Span::UNDEFINED) });
		}
		let last = e.append(Expression::Compose { ty: res_ty, components: comps }, Span::UNDEFINED);
		out.push(Statement::Emit(naga::Range::new_from_bounds(start, last)), Span::UNDEFINED);
		done += 1;
		last
	});
	f.body = body;
	if done == 0 {
		return Err("layerOut: the vertex entry point returns nothing".into());
	}
	Ok(())
}

fn rewrite_returns(b: &mut naga::Block, f: &mut dyn FnMut(Handle<Expression>, &mut naga::Block) -> Handle<Expression>) {
	let old = std::mem::take(b);
	for (s, span) in old.span_into_iter() {
		match s {
			Statement::Return { value: Some(v) } => {
				let nv = f(v, b);
				b.push(Statement::Return { value: Some(nv) }, span);
			}
			Statement::Block(mut x) => {
				rewrite_returns(&mut x, f);
				b.push(Statement::Block(x), span);
			}
			Statement::If { condition, mut accept, mut reject } => {
				rewrite_returns(&mut accept, f);
				rewrite_returns(&mut reject, f);
				b.push(Statement::If { condition, accept, reject }, span);
			}
			Statement::Switch { selector, mut cases } => {
				for c in cases.iter_mut() {
					rewrite_returns(&mut c.body, f);
				}
				b.push(Statement::Switch { selector, cases }, span);
			}
			Statement::Loop { mut body, mut continuing, break_if } => {
				rewrite_returns(&mut body, f);
				rewrite_returns(&mut continuing, f);
				b.push(Statement::Loop { body, continuing, break_if }, span);
			}
			s => b.push(s, span),
		}
	}
}
