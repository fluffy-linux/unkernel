// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Loop continues that make a later barrier non-uniform for WGSL. llama.cpp's
// mul_mat_vec_q2_k/q3_k/q6_k (calc_superblock with all_threads false) do,
// in a loop whose own condition is uniform:
//
//   loop { ...; workgroupBarrier(); if (i >= n) { continue; } REST; }
//
// where i depends on the invocation. Vulkan only needs every invocation of
// the workgroup to reach the barrier, which they do; WGSL's uniformity
// analysis treats everything after a non-uniform continue as non-uniform,
// the next iteration's barrier included, and Tint refuses the shader. In
// loops that may execute a control barrier (directly, in a nested
// statement or through a call), two exact rewrites:
//
//   if (c) { A; continue; } REST  ->  if (c) { A; continue; } else { REST }
//
// (A ends in a continue, so REST ran only when c was false; the mirror
// image too, with the continue in the else branch), and a continue in tail
// position of the loop body (nothing of the body runs after it: the jump is
// the fall-through into the continuing block) is dropped. The loop above
// becomes
//
//   loop { ...; workgroupBarrier(); if (i >= n) { } else { REST } }
//
// whose if falls through on both sides, so WGSL takes the code after it,
// and the next iteration, as uniform again. No statement is added,
// reordered or evaluated differently; only the continues that are
// fall-throughs go, so the WGSL computes what the SPIR-V does. Continues
// inside a switch, or under an if that more statements of the body follow,
// stay (the shader is then refused as before). The caller keeps the
// unchanged module when the result does not validate (an expression the
// continuing block uses moved into a branch).

use naga::{Block, Function, Handle, Module, Statement};

// Functions that may execute a control barrier (a handful at most).
type Set = Vec<Handle<Function>>;

pub fn uniform_loop_continues(module: &mut Module) -> bool {
	// Functions that may execute a control barrier, transitively.
	let mut bar: Set = Vec::new();
	loop {
		let add: Vec<Handle<Function>> = module.functions.iter().filter(|(h, f)| !bar.contains(h) && has_barrier(&f.body, &bar)).map(|(h, _)| h).collect();
		if add.is_empty() {
			break;
		}
		bar.extend(add);
	}
	let mut changed = false;
	for (_, f) in module.functions.iter_mut() {
		changed |= walk(&mut f.body, &bar);
	}
	for ep in module.entry_points.iter_mut() {
		changed |= walk(&mut ep.function.body, &bar);
	}
	changed
}

// Whether the block may execute a control barrier (or a
// workgroupUniformLoad, which WGSL also wants in uniform control flow).
fn has_barrier(b: &Block, bar: &Set) -> bool {
	b.iter().any(|s| match s {
		Statement::ControlBarrier(_) | Statement::WorkGroupUniformLoad { .. } => true,
		Statement::Call { function, .. } => bar.contains(function),
		Statement::Block(x) => has_barrier(x, bar),
		Statement::If { accept, reject, .. } => has_barrier(accept, bar) || has_barrier(reject, bar),
		Statement::Switch { cases, .. } => cases.iter().any(|c| has_barrier(&c.body, bar)),
		Statement::Loop { body, continuing, .. } => has_barrier(body, bar) || has_barrier(continuing, bar),
		_ => false,
	})
}

// Every loop in the block, nested ones included.
fn walk(b: &mut Block, bar: &Set) -> bool {
	let mut changed = false;
	for s in b.iter_mut() {
		match s {
			Statement::Loop { body, continuing, .. } => {
				if has_barrier(body, bar) || has_barrier(continuing, bar) {
					changed |= restructure(body, true);
				}
				changed |= walk(body, bar);
				changed |= walk(continuing, bar);
			}
			Statement::Block(x) => changed |= walk(x, bar),
			Statement::If { accept, reject, .. } => {
				changed |= walk(accept, bar);
				changed |= walk(reject, bar);
			}
			Statement::Switch { cases, .. } => {
				for c in cases.iter_mut() {
					changed |= walk(&mut c.body, bar);
				}
			}
			_ => {}
		}
	}
	changed
}

fn ends_in_continue(b: &Block) -> bool {
	matches!(b.last(), Some(Statement::Continue))
}

// A block whose last statement jumps: what follows it is unreachable.
fn ends_in_jump(b: &Block) -> bool {
	matches!(b.last(), Some(Statement::Continue | Statement::Break | Statement::Return { .. } | Statement::Kill))
}

fn split_off(b: &mut Block, at: usize) -> Block {
	let mut head = Block::new();
	let mut tail = Block::new();
	for (i, (s, sp)) in std::mem::take(b).span_into_iter().enumerate() {
		if i < at {
			head.push(s, sp);
		} else {
			tail.push(s, sp);
		}
	}
	*b = head;
	tail
}

// A block of the loop body outside nested loops and switches (a continue
// there belongs to this loop); `tail`: nothing of the body runs after it.
fn restructure(b: &mut Block, tail: bool) -> bool {
	let mut changed = false;
	let mut i = 0;
	while i + 1 < b.len() {
		let target = match &b[i] {
			Statement::If { accept, reject, .. } if ends_in_continue(accept) && !ends_in_jump(reject) => Some(false),
			Statement::If { accept, reject, .. } if ends_in_continue(reject) && !ends_in_jump(accept) => Some(true),
			_ => None,
		};
		if let Some(into_accept) = target {
			let rest = split_off(b, i + 1);
			if let Statement::If { accept, reject, .. } = &mut b[i] {
				if into_accept { accept } else { reject }.extend_block(rest);
			}
			changed = true;
			break;
		}
		i += 1;
	}
	let n = b.len();
	for (j, s) in b.iter_mut().enumerate() {
		let t = tail && j + 1 == n;
		match s {
			Statement::If { accept, reject, .. } => {
				changed |= restructure(accept, t);
				changed |= restructure(reject, t);
			}
			Statement::Block(x) => changed |= restructure(x, t),
			_ => {}
		}
	}
	if tail && ends_in_continue(b) {
		b.cull(b.len() - 1..);
		changed = true;
	}
	changed
}

// Values read from workgroup memory right after a barrier. UE5's Lumen
// screen probe passes count samples into a workgroup counter, then loop
// over the count with barriers in the loop:
//
//   workgroupBarrier(); let n = atomicLoad(&Count); loop { if (n > 1) { ...; workgroupBarrier(); } }
//
// Every invocation reads the same n (no invocation writes Count between the
// barrier and the next one), so Vulkan takes the loop as uniform; WGSL's
// uniformity analysis takes every read of workgroup memory as
// non-uniform and refuses the loop's barrier. WGSL's workgroupUniformLoad
// is that read made uniform: a workgroup barrier, the load, and another
// barrier (Tint), its result uniform. A load (atomicLoad included) of a
// workgroup variable, or of one of its elements at constant indices (a
// uniform pointer, as WGSL wants), that follows a ControlBarrier in the same
// block with only straight-line statements between (so it is reached
// exactly when the barrier is: no control flow is added a barrier) becomes
// one. The extra barriers only take away interleavings the SPIR-V allowed,
// so the values computed are ones Vulkan could give. When nothing reads
// workgroup memory between the barrier and the load and the barrier orders
// workgroup memory only, the barrier is dropped (workgroupUniformLoad
// begins with the same one). Not done in modules run as virtual
// invocations (virt.rs, whose loops of virtual invocations hold the loads);
// the caller keeps the unchanged module when the result does not validate.

use naga::{AddressSpace, Barrier, Expression, Type};

pub fn uniform_loads(module: &mut Module, info: &naga::valid::ModuleInfo) -> bool {
	let mut changed = false;
	let fhs: Vec<Handle<Function>> = module.functions.iter().map(|(h, _)| h).collect();
	for h in fhs {
		let mut f = std::mem::replace(&mut module.functions[h], Function::default());
		changed |= in_function(module, &mut f, &info[h]);
		module.functions[h] = f;
	}
	for i in 0..module.entry_points.len() {
		let mut f = std::mem::take(&mut module.entry_points[i].function);
		changed |= in_function(module, &mut f, info.get_entry_point(i));
		module.entry_points[i].function = f;
	}
	changed
}

type H = Handle<Expression>;

fn in_function(module: &mut Module, f: &mut Function, fi: &naga::valid::FunctionInfo) -> bool {
	let mut body = std::mem::take(&mut f.body);
	let changed = in_block(module, f, fi, &mut body);
	f.body = body;
	changed
}

// The root of a pointer expression: Some(true) a workgroup global reached
// through constant indices only (uniform), Some(false) workgroup memory at
// another pointer (or one this pass cannot tell), None not workgroup memory.
fn workgroup_ptr(module: &Module, f: &Function, mut p: H) -> Option<bool> {
	let mut uniform = true;
	loop {
		match f.expressions[p] {
			Expression::GlobalVariable(g) => return if module.global_variables[g].space == AddressSpace::WorkGroup { Some(uniform) } else { None },
			Expression::LocalVariable(_) => return None,
			Expression::AccessIndex { base, .. } => p = base,
			Expression::Access { base, index } => {
				if !matches!(f.expressions[index], Expression::Literal(_) | Expression::Constant(_)) {
					uniform = false;
				}
				p = base;
			}
			_ => return Some(false),
		}
	}
}

fn in_block(module: &mut Module, f: &mut Function, fi: &naga::valid::FunctionInfo, b: &mut Block) -> bool {
	let mut changed = false;
	for s in b.iter_mut() {
		match s {
			Statement::Block(x) => changed |= in_block(module, f, fi, x),
			Statement::If { accept, reject, .. } => {
				changed |= in_block(module, f, fi, accept);
				changed |= in_block(module, f, fi, reject);
			}
			Statement::Switch { cases, .. } => {
				for c in cases.iter_mut() {
					changed |= in_block(module, f, fi, &mut c.body);
				}
			}
			Statement::Loop { body, continuing, .. } => {
				changed |= in_block(module, f, fi, body);
				changed |= in_block(module, f, fi, continuing);
			}
			_ => {}
		}
	}
	// The loads to convert: (statement index of their Emit, expression).
	let mut loads: Vec<(usize, H)> = Vec::new();
	// Barriers to drop (statement indexes).
	let mut drop: Vec<usize> = Vec::new();
	let mut i = 0;
	while i < b.len() {
		let Statement::ControlBarrier(flags) = b[i] else {
			i += 1;
			continue;
		};
		let barrier = i;
		// Whether workgroup memory was read (or written) since the barrier.
		let mut touched = flags != Barrier::WORK_GROUP;
		let mut first = true;
		i += 1;
		while i < b.len() {
			match &b[i] {
				Statement::Emit(r) => {
					for h in r.clone() {
						let Expression::Load { pointer } = f.expressions[h] else { continue };
						match workgroup_ptr(module, f, pointer) {
							Some(true) if flags.contains(Barrier::WORK_GROUP) => {
								loads.push((i, h));
								if first && !touched {
									drop.push(barrier);
								}
								first = false;
								touched = true;
							}
							Some(_) => touched = true,
							None => {}
						}
					}
				}
				Statement::Store { .. } | Statement::Atomic { .. } | Statement::ImageStore { .. } | Statement::ImageAtomic { .. } | Statement::Call { .. } => touched = true,
				_ => break,
			}
			i += 1;
		}
	}
	if loads.is_empty() {
		return changed;
	}
	// Each load: its Emit split around it, the load a WorkGroupUniformLoad.
	let old = std::mem::take(b);
	for (idx, (s, sp)) in old.span_into_iter().enumerate() {
		if drop.contains(&idx) {
			continue;
		}
		let here: Vec<H> = loads.iter().filter(|(j, _)| *j == idx).map(|(_, h)| *h).collect();
		let Statement::Emit(r) = &s else {
			b.push(s, sp);
			continue;
		};
		if here.is_empty() {
			b.push(s, sp);
			continue;
		}
		let mut start: Option<H> = None;
		let mut last: Option<H> = None;
		for h in r.clone() {
			if here.contains(&h) {
				if let (Some(a), Some(z)) = (start, last) {
					b.push(Statement::Emit(naga::Range::new_from_bounds(a, z)), sp);
				}
				start = None;
				last = None;
				let Expression::Load { pointer } = f.expressions[h] else { unreachable!() };
				let ty = match &fi[h].ty {
					naga::proc::TypeResolution::Handle(t) => *t,
					naga::proc::TypeResolution::Value(inner) => module.types.insert(Type { name: None, inner: inner.clone() }, naga::Span::UNDEFINED),
				};
				f.expressions[h] = Expression::WorkGroupUniformLoadResult { ty };
				b.push(Statement::WorkGroupUniformLoad { pointer, result: h }, sp);
			} else {
				start.get_or_insert(h);
				last = Some(h);
			}
		}
		if let (Some(a), Some(z)) = (start, last) {
			b.push(Statement::Emit(naga::Range::new_from_bounds(a, z)), sp);
		}
	}
	true
}
