// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// OpGroupNonUniformElect (gl's subgroupElect, HLSL's WaveIsFirstLane; UE
// 5.0's depth-of-field gather elects one invocation per subgroup to write
// the subgroup's minima to workgroup memory). WGSL has subgroupElect(), but
// naga's IR has no such operation. Before naga each elect becomes an
// operation naga does carry, at the same place in control flow,
//
//   %m = OpGroupNonUniformBroadcastFirst %uint %scope %MARKER
//   %r = OpINotEqual %bool %m %0
//
// and in the WGSL text the broadcast of the marker constant (which no
// shader has a reason to broadcast) becomes `select(0u, 1u,
// subgroupElect())`. The result is the device's own elect: true for the
// active invocation of the lowest subgroup invocation id.
//
// UE's gather also has its workgroup barrier inside the elected branch:
//
//   if (subgroupElect()) { ATOMICS; workgroupBarrier(); }
//
// Vulkan wants every invocation of the workgroup to reach a barrier that
// one reaches, so this is defined only where every invocation is elected
// (subgroups of 1), yet drivers whose barriers wait per subgroup run it
// as every subgroup reaching the barrier. WGSL refuses it (uniformity).
// barriers_after_elect() moves a barrier that ends an elected branch (but
// for stores to function variables, as spv-in writes the phis after the
// branch: no other invocation sees them) right after the `if`, where every
// invocation that reached the elect waits:
// the same where the SPIR-V is defined, and what those drivers give
// elsewhere (each subgroup's ATOMICS before the barrier, everything after
// the `if` behind it). Only where the `if` tests the elect itself, as DXC
// writes it, not a variable it went through: that stays refused.

use naga::{BinaryOperator, Block, Expression, Function, GatherMode, Handle, Literal, Module, Statement};

const MARKER: u32 = 0x6b77_656c;

const OP_TYPE_INT: u32 = 21;
const OP_CONSTANT: u32 = 43;
const OP_FUNCTION: u32 = 54;
const OP_I_NOT_EQUAL: u32 = 171;
const OP_ELECT: u32 = 333;
const OP_BROADCAST_FIRST: u32 = 338;

fn inst(out: &mut Vec<u32>, op: u32, a: &[u32]) {
	out.push(((a.len() as u32 + 1) << 16) | op);
	out.extend_from_slice(a);
}

/// The SPIR-V pass; true when the module had an elect (patch_wgsl then).
pub fn lower_elect(words: Vec<u32>) -> (Vec<u32>, bool) {
	let mut uint = None;
	let mut any = false;
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		match words[i] & 0xffff {
			OP_TYPE_INT if n == 4 && words[i + 2] == 32 && words[i + 3] == 0 => uint = Some(words[i + 1]),
			OP_ELECT if n == 4 => any = true,
			_ => {}
		}
		i += n;
	}
	if !any {
		return (words, false);
	}
	let mut bound = words[3];
	let mut fresh = || {
		bound += 1;
		bound - 1
	};
	let (new_uint, marker, zero) = (uint.is_none(), fresh(), fresh());
	let uint = uint.unwrap_or_else(&mut fresh);
	let mut out: Vec<u32> = Vec::with_capacity(words.len() + 32);
	out.extend_from_slice(&words[..5]);
	let mut declared = false;
	let mut i = 5;
	while i < words.len() {
		let n = (words[i] >> 16) as usize;
		let op = words[i] & 0xffff;
		if op == OP_FUNCTION && !declared {
			declared = true;
			if new_uint {
				inst(&mut out, OP_TYPE_INT, &[uint, 32, 0]);
			}
			inst(&mut out, OP_CONSTANT, &[uint, marker, MARKER]);
			inst(&mut out, OP_CONSTANT, &[uint, zero, 0]);
		}
		if op == OP_ELECT && n == 4 {
			let (ty, result, scope) = (words[i + 1], words[i + 2], words[i + 3]);
			let m = fresh();
			inst(&mut out, OP_BROADCAST_FIRST, &[uint, m, scope, marker]);
			inst(&mut out, OP_I_NOT_EQUAL, &[ty, result, m, zero]);
		} else {
			out.extend_from_slice(&words[i..i + n]);
		}
		i += n;
	}
	out[3] = bound;
	(out, true)
}

/// After naga: the broadcasts of the marker become WGSL's elect.
pub fn patch_wgsl(wgsl: &mut String) -> Result<(), String> {
	*wgsl = wgsl.replace(&format!("subgroupBroadcastFirst({}u)", MARKER), "select(0u, 1u, subgroupElect())");
	if wgsl.contains(&MARKER.to_string()) {
		return Err("OpGroupNonUniformElect: not written as WGSL's subgroupElect".into());
	}
	Ok(())
}

/// On naga's IR: barriers that end a branch taken by the elected
/// invocations only, moved after the `if`. True when one was.
pub fn barriers_after_elect(module: &mut Module) -> bool {
	let consts = module.constants.clone();
	let gexp = module.global_expressions.clone();
	let is_marker = |f: &Function, h: Handle<Expression>| {
		let e = match f.expressions[h] {
			Expression::Constant(c) => &gexp[consts[c].init],
			ref e => e,
		};
		matches!(e, Expression::Literal(Literal::U32(MARKER)))
	};
	let mut changed = false;
	for f in module.functions.iter_mut().map(|(_, f)| f).chain(module.entry_points.iter_mut().map(|ep| &mut ep.function)) {
		let mut elects = Vec::new();
		collect(&f.body, &mut |argument, result| {
			if is_marker(f, argument) {
				elects.push(result);
			}
		});
		if elects.is_empty() {
			continue;
		}
		let mut body = std::mem::take(&mut f.body);
		changed |= hoist(&mut body, f, &elects);
		f.body = body;
	}
	changed
}

fn collect(b: &Block, found: &mut dyn FnMut(Handle<Expression>, Handle<Expression>)) {
	for s in b.iter() {
		match s {
			Statement::SubgroupGather { mode: GatherMode::BroadcastFirst, argument, result } => found(*argument, *result),
			Statement::Block(x) => collect(x, found),
			Statement::If { accept, reject, .. } => {
				collect(accept, found);
				collect(reject, found);
			}
			Statement::Switch { cases, .. } => cases.iter().for_each(|c| collect(&c.body, found)),
			Statement::Loop { body, continuing, .. } => {
				collect(body, found);
				collect(continuing, found);
			}
			_ => {}
		}
	}
}

fn hoist(b: &mut Block, f: &Function, elects: &[Handle<Expression>]) -> bool {
	let mut changed = false;
	for (mut s, sp) in std::mem::take(b).span_into_iter() {
		let mut after = Vec::new();
		match &mut s {
			Statement::Block(x) => changed |= hoist(x, f, elects),
			Statement::If { condition, accept, reject } => {
				changed |= hoist(accept, f, elects);
				changed |= hoist(reject, f, elects);
				let elected = matches!(f.expressions[*condition], Expression::Binary { op: BinaryOperator::NotEqual, left, .. } if elects.contains(&left));
				while elected && reject.is_empty() {
					// (a value stored was computed before the barrier: an Emit after it stops this)
					let local = |s: &Statement| matches!(s, Statement::Store { pointer, .. } if matches!(f.expressions[*pointer], Expression::LocalVariable(_)));
					let Some(at) = accept.iter().rposition(|s| !local(s)) else { break };
					let Statement::ControlBarrier(flags) = accept[at] else { break };
					accept.cull(at..at + 1);
					after.push(flags);
				}
			}
			Statement::Switch { cases, .. } => cases.iter_mut().for_each(|c| changed |= hoist(&mut c.body, f, elects)),
			Statement::Loop { body, continuing, .. } => {
				changed |= hoist(body, f, elects);
				changed |= hoist(continuing, f, elects);
			}
			_ => {}
		}
		b.push(s, sp);
		changed |= !after.is_empty();
		for flags in after.into_iter().rev() {
			b.push(Statement::ControlBarrier(flags), sp);
		}
	}
	changed
}
