// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Expressions nested too deeply for the WGSL parsers. naga's writer inlines
// every expression used once (all but loads, image operations and values
// used twice or more), each binary operation in its own parentheses, so a
// chain of single-use operations becomes one expression nested as deep as
// the chain is long. DXC's output for Unreal Engine 5's histogram compute
// shaders sums 128 loads in an unrolled loop:
//
//   SharedHistogram[i] = ((((((_e271 + _e274) + _e278) + ...) + _e778);
//
// which Tint (Chrome) refuses, "maximum parser recursive depth reached":
// its parser allows 128 levels of parentheses, brackets, braces and unary
// operators together (kMaxParseDepth in src/tint/lang/wgsl/reader/parser/
// parser.cc), and naga's WGSL front end (Firefox) 200 levels of
// expressions and statements together (Parser::track_recursion). An
// expression whose inlined depth would pass MAX_DEPTH becomes a named one,
// which the writer emits as a `let` where the expression is emitted: the
// same value at the same place, only spelled in two statements.

use naga::{Expression as E, Handle, Statement as S, TypeInner};

/// Inlined nesting allowed before an expression gets a `let`: a level is
/// one or two of Tint's (a parenthesized binary operation, a call, a
/// unary operator and its operand), and statements nest around it too.
const MAX_DEPTH: u32 = 32;

pub fn bake_deep_expressions(module: &mut naga::Module, info: &naga::valid::ModuleInfo) {
	let types = &module.types;
	for (h, f) in module.functions.iter_mut() {
		bake(f, &info[h], types);
	}
	for (i, ep) in module.entry_points.iter_mut().enumerate() {
		bake(&mut ep.function, info.get_entry_point(i), types);
	}
}

fn bake(f: &mut naga::Function, fi: &naga::valid::FunctionInfo, types: &naga::UniqueArena<naga::Type>) {
	// Only expressions in an Emit range are written where they are emitted.
	let mut emitted = vec![false; f.expressions.len()];
	mark_emitted(&f.body, &mut emitted);
	let mut depth = vec![0u32; f.expressions.len()];
	let mut named = Vec::new();
	// The arena is in order: operands come before the expressions using them.
	for (h, e) in f.expressions.iter() {
		let i = h.index();
		if !emitted[i] || f.named_expressions.contains_key(&h) {
			continue;
		}
		let baked = e.bake_ref_count() <= fi[h].ref_count || matches!(e, E::ImageLoad { .. } | E::ImageQuery { .. } | E::ImageSample { .. });
		if baked {
			continue;
		}
		let mut d = 0;
		operands(e, |o| d = d.max(depth[o.index()]));
		d += 1;
		if d > MAX_DEPTH && !matches!(fi[h].ty.inner_with(types), TypeInner::Pointer { .. } | TypeInner::ValuePointer { .. }) {
			named.push(h);
			d = 0;
		}
		depth[i] = d;
	}
	for h in named {
		f.named_expressions.insert(h, "deep".into());
	}
}

fn mark_emitted(block: &naga::Block, emitted: &mut [bool]) {
	for st in block.iter() {
		match st {
			S::Emit(r) => {
				for h in r.clone() {
					emitted[h.index()] = true;
				}
			}
			S::Block(b) => mark_emitted(b, emitted),
			S::If { accept, reject, .. } => {
				mark_emitted(accept, emitted);
				mark_emitted(reject, emitted);
			}
			S::Switch { cases, .. } => {
				for c in cases {
					mark_emitted(&c.body, emitted);
				}
			}
			S::Loop { body, continuing, .. } => {
				mark_emitted(body, emitted);
				mark_emitted(continuing, emitted);
			}
			_ => {}
		}
	}
}

/// The operands an inlined expression writes (image operations, always
/// named, are left out).
fn operands(e: &E, mut f: impl FnMut(Handle<E>)) {
	match *e {
		E::Compose { ref components, .. } => components.iter().for_each(|&c| f(c)),
		E::Access { base, index } => {
			f(base);
			f(index);
		}
		E::AccessIndex { base, .. } => f(base),
		E::Splat { value, .. } => f(value),
		E::Swizzle { vector, .. } => f(vector),
		E::Load { pointer } => f(pointer),
		E::Unary { expr, .. } | E::Derivative { expr, .. } | E::As { expr, .. } => f(expr),
		E::Binary { left, right, .. } => {
			f(left);
			f(right);
		}
		E::Select { condition, accept, reject } => {
			f(condition);
			f(accept);
			f(reject);
		}
		E::Relational { argument, .. } => f(argument),
		E::Math { arg, arg1, arg2, arg3, .. } => {
			f(arg);
			[arg1, arg2, arg3].into_iter().flatten().for_each(f);
		}
		E::ArrayLength(x) => f(x),
		_ => {}
	}
}
