// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// kwvk-naga: translates Vulkan SPIR-V to WGSL for the WebGPU host renderer
// (js/core/vk-shader.ts, contract in vk/PROTOCOL.md "Shaders and
// coordinates"). A plain C ABI, no wasm-bindgen:
//
//   kwvk_alloc(len) -> ptr, kwvk_free(ptr, len)
//   kwvk_translate(spv, spv_len, opts, opts_len) -> ptr to [u32 len][JSON]
//
// opts is "key=value" lines: stage, entry, flipY, pushGroup, spec.<id>.
// The result is {"wgsl","entryPoint","bindings",["pushConstantSize"]} or
// {"error"}; the caller frees it with kwvk_free(ptr, 4 + len).
//
// Before naga (spirv.rs): OpLine/OpNoLine dropped, storage buffers the
// module never writes made read-only, spec constants baked and
// OpSpecConstantOp folded, isinf/isnan as bit tests, gl_SampleMask as a
// u32, combined image samplers split, every binding doubled, output
// blocks given per-member locations, std140 scalar/vec2 arrays wrapped,
// uniform blocks WGSL cannot lay out repacked into u32 words (uniform.rs).
// On naga's IR: gl_PointSize dropped, input blocks split, push constants
// become a uniform buffer, only the requested entry point kept and what it
// reaches (constant branches and unreachable statements pruned), uniform
// compute builtins passed to helpers as arguments (builtins.rs), loop
// continues that would make a barrier non-uniform restructured and
// workgroup memory read right after a barrier read uniformly (flow.rs).
// Compute modules with subgroup builtins but no subgroup operation get the
// builtins as arithmetic on the local index for opts subgroupSize
// (subgroup.rs, a SPIR-V pass). OpGroupNonUniformElect becomes WGSL's
// subgroupElect (elect.rs, a SPIR-V pass and a patch of the WGSL text).
// Layered rendering (layer.rs): a fragment stage's gl_Layer and a vertex
// stage's opts layerOut read the override kwvk_layer, the layer drawn.
// On the WGSL text: struct padding for Vulkan offsets, and fragment shaders
// turn off derivative_uniformity. flipY is spv-in's adjust_coordinate_space.

mod builtins;
mod depth;
mod dim1d;
mod elect;
mod flow;
mod imgatom;
mod layer;
mod small;
mod spirv;
mod subgroup;
mod texel;
mod uniform;
mod virt;
mod wgflat;

use naga::{AddressSpace, ImageClass, ImageDimension, ScalarKind, StorageAccess, TypeInner};
use std::fmt::Write as _;

// The passes' maps and sets, with a fixed hasher: std's RandomState seeds
// each map differently (on wasm32 from a count of the maps made before), and
// iteration order reaches the output in places (ids, declaration order), so
// the same module translated twice gave different WGSL. With a fixed seed the
// output depends on the input alone (vk/naga/test/run.ts checks).
type FixedState = std::hash::BuildHasherDefault<std::collections::hash_map::DefaultHasher>;
pub(crate) type HashMap<K, V> = std::collections::HashMap<K, V, FixedState>;
pub(crate) type HashSet<K> = std::collections::HashSet<K, FixedState>;

#[no_mangle]
pub extern "C" fn kwvk_alloc(len: usize) -> *mut u8 {
	let mut v: Vec<u8> = Vec::with_capacity(len.max(1));
	let p = v.as_mut_ptr();
	std::mem::forget(v);
	p
}

#[no_mangle]
pub unsafe extern "C" fn kwvk_free(ptr: *mut u8, len: usize) {
	drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub unsafe extern "C" fn kwvk_translate(spv: *const u8, spv_len: usize, opts: *const u8, opts_len: usize) -> *mut u8 {
	let spv = std::slice::from_raw_parts(spv, spv_len);
	let opts = std::str::from_utf8(std::slice::from_raw_parts(opts, opts_len)).unwrap_or("");
	let json = match translate(spv, &Opts::parse(opts)) {
		Ok(s) => s,
		Err(e) => {
			let mut s = String::from("{\"error\":");
			json_str(&mut s, &e);
			s.push('}');
			s
		}
	};
	let mut out = Vec::with_capacity(4 + json.len());
	out.extend_from_slice(&(json.len() as u32).to_le_bytes());
	out.extend_from_slice(json.as_bytes());
	let len = out.len();
	let p = kwvk_alloc(len);
	std::ptr::copy_nonoverlapping(out.as_ptr(), p, len);
	p
}

struct Opts {
	stage: naga::ShaderStage,
	entry: String,
	flip_y: bool,
	push_group: u32,
	draw_params: bool,
	spec: Vec<(String, f64)>,
	arrays: Vec<(u32, u32, u32, u32)>,
	dump: bool,
	link: Vec<(u32, String, String)>,
	storage_formats: Vec<(u32, u32, u32)>,
	features: Vec<String>,
	limits: Option<[u32; 4]>,
	subgroup_size: Option<u32>,
	layer_out: Option<u32>,
	point_size: Option<u32>,
	point_coord: Option<u32>,
}

impl Opts {
	fn parse(s: &str) -> Opts {
		NO_VALIDATE.store(false, std::sync::atomic::Ordering::Relaxed);
		STD_LAYOUT.store(false, std::sync::atomic::Ordering::Relaxed);
		let mut o = Opts { stage: naga::ShaderStage::Vertex, entry: "main".into(), flip_y: false, push_group: 0, draw_params: false, spec: Vec::new(), arrays: Vec::new(), dump: false, link: Vec::new(), storage_formats: Vec::new(), features: Vec::new(), limits: None, subgroup_size: None, layer_out: None, point_size: None, point_coord: None };
		for line in s.lines() {
			let Some((k, v)) = line.split_once('=') else { continue };
			match k {
				"stage" => {
					o.stage = match v {
						"fragment" => naga::ShaderStage::Fragment,
						"compute" => naga::ShaderStage::Compute,
						_ => naga::ShaderStage::Vertex,
					}
				}
				"entry" => o.entry = v.into(),
				"flipY" => o.flip_y = v == "1" || v == "true",
				"dump" => o.dump = v == "1",
				"limits" => {
					let n: Vec<u32> = v.split(',').filter_map(|x| x.parse().ok()).collect();
					if n.len() == 4 {
						o.limits = Some([n[0], n[1], n[2], n[3]]);
					}
				}
				"subgroupSize" => o.subgroup_size = v.parse().ok().filter(|&n: &u32| n > 0),
				"layerOut" => o.layer_out = v.parse().ok(),
				"pointSize" => o.point_size = v.parse().ok(),
				"pointCoord" => o.point_coord = v.parse().ok(),
				"features" => o.features = v.split(',').filter(|x| !x.is_empty()).map(String::from).collect(),
				"noValidate" => NO_VALIDATE.store(v == "1", std::sync::atomic::Ordering::Relaxed),
				"drawParams" => o.draw_params = v == "1",
				"pushGroup" => o.push_group = v.parse().unwrap_or(0),
				_ => {
					// format.<set>.<binding>=<SPIR-V ImageFormat>
					if let Some(sb) = k.strip_prefix("format.") {
						let n: Vec<u32> = sb.split('.').chain(std::iter::once(v)).filter_map(|x| x.parse().ok()).collect();
						if n.len() == 3 {
							o.storage_formats.push((n[0], n[1], n[2]));
						}
					}
					// link.<location>=<interpolation>,<sampling>
					if let Some(l) = k.strip_prefix("link.").and_then(|l| l.parse().ok()) {
						let (i, smp) = v.split_once(',').unwrap_or((v, ""));
						o.link.push((l, i.into(), smp.into()));
					}
					// array.<set>.<binding>=<base>,<count>
					if let Some(sb) = k.strip_prefix("array.") {
						let n: Vec<u32> = sb.split('.').chain(v.split(',')).filter_map(|x| x.parse().ok()).collect();
						if n.len() == 4 {
							o.arrays.push((n[0], n[1], n[2], n[3]));
						}
					}
					if let Some(id) = k.strip_prefix("spec.") {
						let val = match v {
							"true" => 1.0,
							"false" => 0.0,
							_ => v.parse().unwrap_or(0.0),
						};
						o.spec.push((id.into(), val));
					}
				}
			}
		}
		o
	}
}

fn err_chain(e: &dyn std::error::Error) -> String {
	let mut s = e.to_string();
	let mut cur = e.source();
	while let Some(c) = cur {
		let t = c.to_string();
		if !s.contains(&t) {
			s.push_str(": ");
			s.push_str(&t);
		}
		cur = c.source();
	}
	s
}

static NO_VALIDATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// A storage image the stage both reads and writes (spirv.rs
// mark_storage_image_access found both uses) needs read_write access,
// which WebGPU allows for r32float, r32uint and r32sint, and with the
// texture-formats-tier2 feature (opts.features, the device's) for 12 more
// formats. Others are refused here, naming the binding and the format,
// rather than by WebGPU's layout check.
// The formats above at their SPIR-V ImageFormat numbers (mark_storage_image_access).
const RW_CORE_SPV: &[u32] = &[3, 24, 33];
const RW_TIER2_SPV: &[u32] = &[15, 39, 29, 4, 32, 23, 38, 28, 9, 31, 22, 2, 30, 21, 1];

fn norm16(f: naga::StorageFormat) -> bool {
	use naga::StorageFormat as F;
	matches!(f, F::R16Unorm | F::R16Snorm | F::Rg16Unorm | F::Rg16Snorm | F::Rgba16Unorm | F::Rgba16Snorm)
}

fn read_write_storage_images(module: &naga::Module, features: &[String]) -> Result<(), String> {
	const CORE: &[&str] = &["r32float", "r32uint", "r32sint"];
	const TIER2: &[&str] = &[
		"r8unorm", "r8uint", "r8sint", "rgba8unorm", "rgba8uint", "rgba8sint", "r16uint", "r16sint", "r16float", "rgba16uint", "rgba16sint", "rgba16float", "rgba32uint", "rgba32sint", "rgba32float",
	];
	let tier2 = features.iter().any(|f| f == "texture-formats-tier2");
	for (_, gv) in module.global_variables.iter() {
		let mut t = gv.ty;
		while let TypeInner::BindingArray { base, .. } | TypeInner::Array { base, .. } = module.types[t].inner {
			t = base;
		}
		let TypeInner::Image { class: ImageClass::Storage { format, access }, .. } = module.types[t].inner else { continue };
		if !access.contains(StorageAccess::LOAD | StorageAccess::STORE) {
			continue;
		}
		let f = format!("{:?}", format).to_lowercase();
		if CORE.contains(&f.as_str()) || (tier2 && TIER2.contains(&f.as_str())) {
			continue;
		}
		let at = gv.binding.as_ref().map(|b| format!(" (set {} binding {})", b.group, b.binding >> 1)).unwrap_or_default();
		return Err(format!(
			"storage image {}{} of format {} is both read and written: WebGPU allows that for r32float, r32uint and r32sint{}",
			gv.name.as_deref().unwrap_or("?"),
			at,
			f,
			if TIER2.contains(&f.as_str()) { ", and for this format with the texture-formats-tier2 feature, which the device lacks" } else { " only" }
		));
	}
	Ok(())
}

// What WGSL allows on WebGPU, as Firefox's naga grants it: the core
// language and every optional WebGPU feature the translator may enable
// (the WGSL's `enable`s, and texture-formats-tier1 for a 16-bit norm
// storage texture, become result.requires, which the host checks against
// the device). Nothing naga-only (push constants, binding arrays,
// 64-bit types, early_depth_test...).
pub fn webgpu_capabilities() -> naga::valid::Capabilities {
	use naga::valid::Capabilities as C;
	C::MULTISAMPLED_SHADING | C::STORAGE_TEXTURE_16BIT_NORM_FORMATS | C::CUBE_ARRAY_TEXTURES | C::SHADER_FLOAT16_IN_FLOAT32 | C::SHADER_FLOAT16 | C::SUBGROUP | C::CLIP_DISTANCES | C::DUAL_SOURCE_BLENDING | C::PRIMITIVE_INDEX
}

// Set when a module passed only without naga's struct layout checks: a
// uniform block uniform.rs could not repack, which WGSL accepts only with
// the uniform_buffer_standard_layout language feature (Chrome).
static STD_LAYOUT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The second half of spirv.rs array_image_sizes: the sample count of an
/// arrayed image is its number of layers.
fn array_layer_queries(module: &mut naga::Module) {
	let arrayed = |t: naga::Handle<naga::Type>| matches!(module.types[t].inner, TypeInner::Image { arrayed: true, .. });
	let globals: crate::HashSet<_> = module.global_variables.iter().filter(|(_, g)| arrayed(g.ty)).map(|(h, _)| h).collect();
	if globals.is_empty() {
		return;
	}
	let fix = |f: &mut naga::Function| {
		let args: Vec<bool> = f.arguments.iter().map(|a| arrayed(a.ty)).collect();
		let layered = |e: &naga::Expression| match *e {
			naga::Expression::GlobalVariable(g) => globals.contains(&g),
			naga::Expression::FunctionArgument(i) => args[i as usize],
			_ => false,
		};
		let images: crate::HashSet<_> = f.expressions.iter().filter(|(_, e)| layered(e)).map(|(h, _)| h).collect();
		for (_, e) in f.expressions.iter_mut() {
			if let naga::Expression::ImageQuery { image, query } = e {
				if images.contains(image) && matches!(query, naga::ImageQuery::NumSamples) {
					*query = naga::ImageQuery::NumLayers;
				}
			}
		}
	};
	module.functions.iter_mut().for_each(|(_, f)| fix(f));
	module.entry_points.iter_mut().for_each(|e| fix(&mut e.function));
}

fn validate(module: &naga::Module) -> Result<naga::valid::ModuleInfo, String> {
	// Struct layouts are checked as WGSL requires them (uniform blocks
	// WGSL cannot lay out were repacked: uniform.rs). Uniformity is left
	// to WebGPU (naga's analysis differs from Tint's).
	use naga::valid::ValidationFlags as F;
	let mut flags = F::all() & !F::CONTROL_FLOW_UNIFORMITY;
	if NO_VALIDATE.load(std::sync::atomic::Ordering::Relaxed) {
		// Debugging (opts noValidate=1): see the WGSL naga would reject.
		flags = F::empty();
	}
	let strict = naga::valid::Validator::new(flags, webgpu_capabilities()).validate(module);
	match strict {
		Ok(i) => Ok(i),
		Err(e) => match naga::valid::Validator::new(flags & !F::STRUCT_LAYOUTS, webgpu_capabilities()).validate(module) {
			Ok(i) => {
				STD_LAYOUT.store(true, std::sync::atomic::Ordering::Relaxed);
				Ok(i)
			}
			Err(_) => Err(format!("validation: {}", err_chain(&e))),
		},
	}
}

fn translate(spv: &[u8], o: &Opts) -> Result<String, String> {
	if spv.len() % 4 != 0 || spv.len() < 20 {
		return Err("SPIR-V: bad length".into());
	}
	let words: Vec<u32> = spv.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
	spirv::check(&words)?;
	let link = [&o.link[..], &spirv::auxiliary_sampling(&words, o.stage == naga::ShaderStage::Fragment)].concat();
	let words = spirv::strip_debug_lines(words);
	let words = spirv::strip_google_hlsl(words);
	let words = spirv::member_access_to_variables(words);
	let words = spirv::mark_unwritten_buffers(words);
	// images of formats this stage may read and write stay read_write (spirv.rs): not in vertex
	// stages (WebGPU has no writable storage there)
	let tier2 = o.features.iter().any(|f| f == "texture-formats-tier2");
	let keep_rw = |f: u32| o.stage != naga::ShaderStage::Vertex && (RW_CORE_SPV.contains(&f) || (tier2 && RW_TIER2_SPV.contains(&f)));
	let words = spirv::mark_storage_image_access(words, &o.storage_formats, &keep_rw);
	let words = spirv::bake_spec_constants(words, &o.spec);
	let words = spirv::fold_spec_ops(words);
	let words = spirv::default_switch_cases(words);
	let words = if o.draw_params { spirv::draw_parameters(words) } else { words };
	let words = match o.point_coord {
		Some(l) => spirv::point_coord_input(words, l),
		_ => words,
	};
	let words = spirv::misc_fixes(words);
	let words = spirv::nonfinite_constants(spirv::nonfinite_bitcasts(words));
	let words = spirv::strip_memory_operands(words);
	// Subgroup builtins without subgroup operations: arithmetic on the local
	// index for the subgroup size the ICD reports (subgroup.rs).
	let words = match (o.stage, o.subgroup_size) {
		(naga::ShaderStage::Compute, Some(n)) => subgroup::lower_subgroup_builtins(words, n),
		_ => words,
	};
	// Subgroup builtins in a multi-dimensional workgroup: one dimension (wgflat.rs).
	let words = if o.stage == naga::ShaderStage::Compute { wgflat::flatten_workgroup(words, &o.entry) } else { words };
	let words = spirv::lower_umul_extended(words);
	let words = spirv::int_inst_signedness(words);
	let words = spirv::select_vector_logical_ops(words);
	let words = spirv::lower_isinf_isnan(words);
	let words = spirv::output_sample_mask(words);
	// gl_Layer in a fragment stage: the host's per-layer constant (layer.rs)
	let words = if o.stage == naga::ShaderStage::Fragment { layer::fragment_layer_input(words).0 } else { words };
	let words = spirv::localize_subgroup_operands(words);
	// OpGroupNonUniformElect, which naga lacks (elect.rs; the WGSL is patched below)
	let (words, elects) = elect::lower_elect(words);
	let words = spirv::fetch_offsets(words);
	// 1D images are 2D ones of height 1 on the host (dim1d.rs).
	let words = dim1d::lower_1d_images(words);
	// Texel buffers: storage buffers of words and a uniform per binding (texel.rs).
	let (words, texel) = texel::lower_texel_buffers(words, o.stage == naga::ShaderStage::Vertex, &o.storage_formats)?;
	// Image atomics on R32 storage images of a compute stage: a storage
	// buffer of the texels' words and a uniform (imgatom.rs); on any other
	// image refused, named (imgatom.rs, spirv.rs).
	let (words, img_words) = imgatom::lower_image_atomics(words, o.stage == naga::ShaderStage::Compute)?;
	spirv::refuse_image_atomics(&words)?;
	let words = spirv::array_image_sizes(words);
	let words = small::lower_small_storage(words, o.features.iter().any(|f| f == "shader-f16"))?;
	let words = spirv::merge_aliased_buffers(words);
	let words = spirv::merge_uniform_blocks(words);
	let words = spirv::storage_image_formats(words, &o.storage_formats);
	let words = spirv::subpass_inputs(words);
	let words = spirv::flatten_io_arrays(words)?;
	let (words, flats) = spirv::flatten_descriptor_arrays(words, &o.arrays)?;
	let fixed: crate::HashMap<u32, u32> = flats.iter().map(|f| (f.var, f.wgsl_binding)).chain(texel.fixed.iter().copied()).chain(img_words.fixed.iter().copied()).collect();
	let words = spirv::split_combined_samplers(words, &fixed)?;
	let words = spirv::wrap_strided_arrays(words)?;
	let words = spirv::split_misaligned_vectors(words);
	let words = uniform::repack_uniform_blocks(words);
	if o.dump {
		// Debugging: the pre-passes' SPIR-V instead of a translation.
		return Err(format!("dump:{}", words.iter().map(|w| format!("{:08x}", w)).collect::<String>()));
	}
	let popts = naga::front::spv::Options {
		adjust_coordinate_space: o.flip_y && o.stage == naga::ShaderStage::Vertex,
		strict_capabilities: false,
		block_ctx_dump_prefix: None,
	};
	let mut module = naga::front::spv::Frontend::new(words.into_iter(), &popts)
		.parse()
		.map_err(|e| format!("SPIR-V parse: {}", err_chain(&e)))?;

	let nep = module.entry_points.len();
	module.entry_points.retain(|ep| ep.name == o.entry && ep.stage == o.stage);
	if module.entry_points.is_empty() {
		return Err(format!("no {:?} entry point named {:?} (module has {})", o.stage, o.entry, nep));
	}

	array_layer_queries(&mut module);
	drop_point_size(&mut module, o.point_size)?;
	defuse_zero_division(&mut module);
	if o.stage == naga::ShaderStage::Compute {
		inline_compute_main(&mut module);
	}
	// Branches on constants (baked spec constants) go, and with them the
	// statements after a return, break or continue (Tint warns "code is
	// unreachable"). Then only what the entry point reaches is kept: the
	// functions it calls and the globals they use (the old inner main of
	// an inlined compute wrapper, which Tint would still analyze, goes too),
	// so the WGSL and the reflection hold only the resources the stage
	// uses, as Vulkan asks to be bound (GZDoom declares a texture at a
	// binding its set layouts do not have; Taisei's SDL GPU shaders).
	{
		let consts = module.constants.clone();
		let gexp = module.global_expressions.clone();
		for ep in module.entry_points.iter_mut() {
			let f = &mut ep.function;
			prune_constant_ifs(&mut f.body, &f.expressions, &consts, &gexp);
		}
		for (_, f) in module.functions.iter_mut() {
			prune_constant_ifs(&mut f.body, &f.expressions, &consts, &gexp);
		}
	}
	naga::compact::compact(&mut module, naga::compact::KeepUnused::No);
	read_write_storage_images(&module, &o.features)?;
	split_input_blocks(&mut module);
	flat_integer_varyings(&mut module, &link);
	for (_, f) in module.functions.iter_mut() {
		fix_switch_fallthrough(&mut f.body);
	}
	for ep in module.entry_points.iter_mut() {
		fix_switch_fallthrough(&mut ep.function.body);
	}
	for (_, gv) in module.global_variables.iter_mut() {
		// WGSL has no `coherent`/`volatile` (naga's @coherent is its own
		// extension; llama.cpp's top_k_mask): storage stays as WGSL's
		// memory model and barriers make it.
		gv.memory_decorations = naga::MemoryDecorations::empty();
		// WGSL has no write-only storage buffers.
		if let AddressSpace::Storage { access } = &mut gv.space {
			if !access.contains(StorageAccess::LOAD) {
				*access |= StorageAccess::LOAD;
			}
		}
	}

	// Push constants -> uniform buffer at @group(pushGroup) @binding(0).
	let mut push_size = None;
	let mut layouter = naga::proc::Layouter::default();
	layouter.update(module.to_ctx()).map_err(|e| format!("layout: {}", e))?;
	for (_, gv) in module.global_variables.iter_mut() {
		if gv.space == AddressSpace::Immediate {
			push_size = Some(layouter[gv.ty].size);
			gv.space = AddressSpace::Uniform;
			gv.binding = Some(naga::ResourceBinding { group: o.push_group, binding: 0 });
		}
	}

	// Uniform builtins read through spv-in's private copies in helpers
	// (builtins.rs): passed down as arguments, kept only when the result
	// still validates.
	if o.stage == naga::ShaderStage::Compute {
		let saved = module.clone();
		if builtins::uniform_builtins(&mut module) && validate(&module).is_err() {
			module = saved;
		}
	}
	// A barrier inside the elected invocations' branch (elect.rs), kept only
	// when the result still validates.
	if elects {
		let saved = module.clone();
		if elect::barriers_after_elect(&mut module) && validate(&module).is_err() {
			module = saved;
		}
	}
	// Barriers after a loop's non-uniform continue (flow.rs): exact
	// rewrites, kept only when the result still validates.
	let saved = module.clone();
	if flow::uniform_loop_continues(&mut module) && validate(&module).is_err() {
		module = saved;
	}
	let mut info = validate(&module)?;
	// A workgroup over the device's limits that shares memory or has
	// barriers: K virtual invocations per invocation (virt.rs), kept only
	// when the result validates (else fit_workgroup refuses it below).
	let mut virt_refused = None;
	let mut virtualized = false;
	if let (naga::ShaderStage::Compute, Some(l)) = (o.stage, o.limits) {
		let saved = module.clone();
		match virt::virtualize(&mut module, &info, &virt::Limits { max: l }).and_then(|done| if done { validate(&module).map(Some) } else { Ok(None) }) {
			Ok(Some(i)) => {
				info = i;
				virtualized = true;
			}
			Ok(None) => module = saved,
			Err(e) => {
				virt_refused = Some(e);
				module = saved;
			}
		}
	}
	// Workgroup memory read right after a barrier: workgroupUniformLoad
	// (flow.rs), kept only when the result validates.
	if o.stage == naga::ShaderStage::Compute && !virtualized {
		let saved = module.clone();
		if flow::uniform_loads(&mut module, &info) {
			match validate(&module) {
				Ok(i) => info = i,
				Err(_) => module = saved,
			}
		}
	}
	let mut pc = naga::back::PipelineConstants::default();
	for (k, v) in &o.spec {
		// Ids the shader does not declare are ignored, as in Vulkan.
		if module.overrides.iter().any(|(_, ov)| ov.id.map(|id| id.to_string()).as_deref() == Some(k.as_str())) {
			pc.insert(k.clone(), *v);
		}
	}
	// Spec constants the host did not set keep their defaults, baked too.
	let (module, info) = naga::back::pipeline_constants::process_overrides(&module, &info, Some((o.stage, &o.entry)), &pc)
		.map_err(|e| format!("specialization: {}", err_chain(&e)))?;
	// The overrides are all baked into constants now; drop their now unused
	// declarations so the host has nothing to feed.
	let (module, info) = if module.overrides.is_empty() {
		(module, info)
	} else {
		let mut m = module.into_owned();
		m.overrides = naga::Arena::new();
		let i = validate(&m)?;
		(std::borrow::Cow::Owned(m), std::borrow::Cow::Owned(i))
	};

	let mut module = module.into_owned();
	// Layered rendering (layer.rs): the override kwvk_layer, added after
	// the others were baked
	let mut layered = layer::store_layer_input(&mut module)?;
	if let (naga::ShaderStage::Vertex, Some(l)) = (o.stage, o.layer_out) {
		layer::cull_other_layers(&mut module, l)?;
		layered = true;
	}
	let info = if layered { std::borrow::Cow::Owned(validate(&module)?) } else { info };
	declare_f16(&mut module);
	let pads = struct_paddings(&mut module)?;
	// Expressions nested past the WGSL parsers' depth limits get a `let` (depth.rs).
	depth::bake_deep_expressions(&mut module, &info);
	let mut wgsl = naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
		.map_err(|e| format!("WGSL: {}", err_chain(&e)))?;
	apply_paddings(&mut wgsl, &pads);
	texel::patch_wgsl(&mut wgsl, &texel)?;
	if elects {
		elect::patch_wgsl(&mut wgsl)?;
	}
	if !wgsl.contains("binding_array<") {
		// Left over from flattened descriptor arrays' unused array types.
		wgsl = wgsl.replace("enable wgpu_binding_array;\n", "");
	}
	if o.stage == naga::ShaderStage::Fragment {
		wgsl.insert_str(0, "diagnostic(off, derivative_uniformity);\n");
	}
	if !wgsl.contains("enable subgroups;") && uses_subgroups(&wgsl) {
		// naga's writer uses subgroup builtins without enabling them.
		wgsl.insert_str(0, "enable subgroups;\n");
	}
	if wgsl.contains("enable subgroups;") {
		// Vulkan's subgroup operations act on the active invocations
		// wherever they are called, as WGSL's do; Tint's uniformity
		// analysis still refuses them outside subgroup uniform control
		// flow (UE 5.0's subgroupAll after a branch on a texture read).
		wgsl.insert_str(0, "diagnostic(off, subgroup_uniformity);\n");
	}
	let dispatch_scale = match (o.stage, o.limits) {
		(naga::ShaderStage::Compute, Some(l)) => fit_workgroup(&mut wgsl, l).map_err(|e| match &virt_refused {
			Some(v) => format!("{}; virtual invocations: {}", e, v),
			None => e,
		})?,
		_ => None,
	};
	let attr = match o.stage {
		naga::ShaderStage::Vertex => "@vertex",
		naga::ShaderStage::Fragment => "@fragment",
		_ => "@compute",
	};
	let entry = wgsl
		.find(attr)
		.and_then(|i| wgsl[i..].find("fn ").map(|j| i + j + 3))
		.map(|i| wgsl[i..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect::<String>())
		.unwrap_or_else(|| o.entry.clone());

	let mut s = String::with_capacity(wgsl.len() + 256);
	s.push_str("{");
	if let Some([x, y, z]) = dispatch_scale {
		let _ = write!(s, "\"dispatchScale\":[{},{},{}],", x, y, z);
	}
	if layered {
		s.push_str("\"layered\":true,");
	}
	s.push_str("\"wgsl\":");
	json_str(&mut s, &wgsl);
	s.push_str(",\"entryPoint\":");
	json_str(&mut s, &entry);
	s.push_str(",\"bindings\":[");
	let mut first = true;
	for (_, gv) in module.global_variables.iter() {
		let Some(rb) = gv.binding else { continue };
		if push_size.is_some() && gv.space == AddressSpace::Uniform && rb.group == o.push_group && rb.binding == 0 {
			continue;
		}
		if !first {
			s.push(',');
		}
		first = false;
		let is_sampler = matches!(module.types[gv.ty].inner, TypeInner::Sampler { .. });
		let flat = flats
			.iter()
			.find(|f| f.set == rb.group && (f.wgsl_binding == rb.binding || (is_sampler && f.wgsl_binding + 1 == rb.binding)));
		let _ = write!(s, "{{\"set\":{},\"binding\":{},\"group\":{},\"wgslBinding\":{},", rb.group, flat.map(|f| f.binding).unwrap_or(rb.binding >> 1), rb.group, rb.binding);
		if let Some(f) = flat {
			let _ = write!(s, "\"arrayIndex\":{},", f.index);
		}
		if let Some(&(_, _, k)) = texel.reflect.iter().find(|t| t.0 == rb.group && t.1 == rb.binding) {
			let _ = write!(s, "\"texel\":\"{}\",", k);
		}
		if texel.words32.contains(&(rb.group, rb.binding)) {
			s.push_str("\"texel32\":true,");
		}
		if let Some(&(_, _, k)) = img_words.reflect.iter().find(|t| t.0 == rb.group && t.1 == rb.binding) {
			let _ = write!(s, "\"imageWords\":\"{}\",", k);
		}
		s.push_str("\"kind\":");
		match gv.space {
			AddressSpace::Uniform => s.push_str("\"uniform\""),
			AddressSpace::Storage { access } => {
				s.push_str(if access.contains(StorageAccess::STORE) { "\"storage\"" } else { "\"read-only-storage\"" })
			}
			_ => match &module.types[gv.ty].inner {
				TypeInner::Sampler { comparison } => {
					s.push_str(if *comparison { "\"comparison-sampler\"" } else { "\"sampler\"" })
				}
				TypeInner::Image { dim, arrayed, class } => {
					let vd = match (dim, arrayed) {
						(ImageDimension::D1, _) => "1d",
						(ImageDimension::D2, false) => "2d",
						(ImageDimension::D2, true) => "2d-array",
						(ImageDimension::D3, _) => "3d",
						(ImageDimension::Cube, false) => "cube",
						(ImageDimension::Cube, true) => "cube-array",
					};
					match class {
						ImageClass::Sampled { kind, multi } => {
							let st = match kind {
								ScalarKind::Sint => "sint",
								ScalarKind::Uint => "uint",
								_ => "float",
							};
							let _ = write!(s, "\"texture\",\"viewDimension\":\"{}\",\"sampleType\":\"{}\",\"multisampled\":{}", vd, st, multi);
						}
						ImageClass::Depth { multi } => {
							let _ = write!(s, "\"texture\",\"viewDimension\":\"{}\",\"sampleType\":\"depth\",\"multisampled\":{}", vd, multi);
						}
						ImageClass::Storage { format, access } => {
							let acc = if access.contains(StorageAccess::LOAD | StorageAccess::STORE) {
								"read-write"
							} else if access.contains(StorageAccess::STORE) {
								"write-only"
							} else {
								"read-only"
							};
							let fmt = format!("{:?}", format).to_lowercase();
							let _ = write!(s, "\"storage-texture\",\"viewDimension\":\"{}\",\"format\":\"{}\",\"access\":\"{}\"", vd, fmt, acc);
						}
						_ => s.push_str("\"texture\""),
					}
				}
				_ => return Err("descriptor arrays are not supported".into()),
			},
		}
		s.push('}');
	}
	s.push(']');
	// The vertex stage's outputs, for the host to pass the fragment stage
	// as opts.link.
	if o.stage == naga::ShaderStage::Vertex {
		s.push_str(",\"varyings\":[");
		let mut first = true;
		if let Some(r) = module.entry_points.first().and_then(|ep| ep.function.result.as_ref()) {
			let mut bs: Vec<naga::Binding> = r.binding.iter().cloned().collect();
			if let TypeInner::Struct { members, .. } = &module.types[r.ty].inner {
				bs.extend(members.iter().filter_map(|m| m.binding.clone()));
			}
			for b in bs {
				if let naga::Binding::Location { location, interpolation, sampling, .. } = b {
					let i = match interpolation {
						Some(naga::Interpolation::Flat) => "flat",
						Some(naga::Interpolation::Linear) => "linear",
						_ => "perspective",
					};
					let smp = match sampling {
						Some(naga::Sampling::Centroid) => "centroid",
						Some(naga::Sampling::Sample) => "sample",
						_ if i == "flat" => "",
						_ => "center",
					};
					let _ = write!(s, "{}{{\"location\":{},\"interpolation\":\"{}\",\"sampling\":\"{}\"}}", if first { "" } else { "," }, location, i, smp);
					first = false;
				}
			}
		}
		s.push(']');
	}
	// WebGPU features the WGSL needs (from its enable directives).
	s.push_str(",\"requires\":[");
	let mut first = true;
	for line in wgsl.lines().filter(|l| l.starts_with("enable ")) {
		for ext in line["enable ".len()..].trim_end_matches(';').split(',') {
			let feat = match ext.trim() {
				"f16" => "shader-f16",
				"subgroups" => "subgroups",
				"clip_distances" => "clip-distances",
				"dual_source_blending" => "dual-source-blending",
				"primitive_index" => "primitive-index",
				other => other, // not a WebGPU feature (e.g. naga's wgpu_*): cannot run
			};
			let _ = write!(s, "{}\"{}\"", if first { "" } else { "," }, feat);
			first = false;
		}
	}
	if module.global_variables.iter().any(|(_, gv)| matches!(module.types[gv.ty].inner, TypeInner::Image { class: ImageClass::Storage { format, .. }, .. } if norm16(format))) {
		// no enable directive in WGSL, but the binding needs the feature
		let _ = write!(s, "{}\"texture-formats-tier1\"", if first { "" } else { "," });
		first = false;
	}
	if STD_LAYOUT.load(std::sync::atomic::Ordering::Relaxed) {
		// A WGSL language feature, not a device feature: the host checks
		// navigator.gpu.wgslLanguageFeatures.
		let _ = write!(s, "{}\"uniform_buffer_standard_layout\"", if first { "" } else { "," });
	}
	s.push(']');
	if let Some(n) = push_size {
		let _ = write!(s, ",\"pushConstantSize\":{}", n);
	}
	s.push('}');
	Ok(s)
}

// Integer division or remainder by a constant zero (llama.cpp's mul_mm:
// `k_pair / (TK / 2)` in a_shmem_index with TK's default 1, in a branch
// dead for that specialization) is undefined in Vulkan but an error for
// naga and Tint, even unreachable. It becomes WGSL's run-time result, so
// no zero divisor reaches the WGSL: x / 0 = x (an identity bitcast) and
// x % 0 = 0 (x - x). Only all-zero divisors (vectors: every component).
fn defuse_zero_division(module: &mut naga::Module) {
	use naga::{BinaryOperator as B, Expression as E, Literal as L};
	fn zero(ex: &naga::Arena<E>, h: naga::Handle<E>, m: &naga::Module, depth: u32) -> Option<ScalarKind> {
		if depth > 8 {
			return None;
		}
		match &ex[h] {
			E::Literal(L::U32(0) | L::U64(0) | L::U16(0)) => Some(ScalarKind::Uint),
			E::Literal(L::I32(0) | L::I64(0) | L::I16(0) | L::AbstractInt(0)) => Some(ScalarKind::Sint),
			E::ZeroValue(ty) => match m.types[*ty].inner {
				TypeInner::Scalar(sc) | TypeInner::Vector { scalar: sc, .. } if matches!(sc.kind, ScalarKind::Uint | ScalarKind::Sint) => Some(sc.kind),
				_ => None,
			},
			E::Constant(c) => zero(&m.global_expressions, m.constants[*c].init, m, depth + 1),
			E::Splat { value, .. } => zero(ex, *value, m, depth + 1),
			E::Compose { components, .. } => {
				let ks: Vec<Option<ScalarKind>> = components.iter().map(|&c| zero(ex, c, m, depth + 1)).collect();
				if !ks.is_empty() && ks.iter().all(|k| k.is_some()) { ks[0] } else { None }
			}
			_ => None,
		}
	}
	let fix = |ex: &naga::Arena<E>, m: &naga::Module| -> Vec<(naga::Handle<E>, E)> {
		let mut v = Vec::new();
		for (h, e) in ex.iter() {
			if let E::Binary { op: op @ (B::Divide | B::Modulo), left, right } = e {
				if let Some(kind) = zero(ex, *right, m, 0) {
					v.push((h, if *op == B::Divide { E::As { expr: *left, kind, convert: None } } else { E::Binary { op: B::Subtract, left: *left, right: *left } }));
				}
			}
		}
		v
	};
	let mut fns: Vec<(naga::Handle<naga::Function>, Vec<(naga::Handle<E>, E)>)> = Vec::new();
	for (fh, f) in module.functions.iter() {
		fns.push((fh, fix(&f.expressions, module)));
	}
	let eps: Vec<Vec<(naga::Handle<E>, E)>> = module.entry_points.iter().map(|ep| fix(&ep.function.expressions, module)).collect();
	for (fh, v) in fns {
		for (h, e) in v {
			module.functions[fh].expressions[h] = e;
		}
	}
	for (i, v) in eps.into_iter().enumerate() {
		for (h, e) in v {
			module.entry_points[i].function.expressions[h] = e;
		}
	}
}

// naga's WGSL writer emits `enable f16;` only for f16 in the type arena,
// but f16 may appear in expressions alone (`f32(f16(x))`, the rounding
// of float16 storage lowered to u32 words: llama.cpp's quantized
// shaders with shader-f16), which every WGSL compiler refuses without
// it. Such a module gets the f16 type, and so the directive.
fn declare_f16(module: &mut naga::Module) {
	use naga::{Expression, Literal, Scalar};
	let f16 = TypeInner::Scalar(Scalar::F16);
	if module.types.iter().any(|(_, t)| t.inner == f16) {
		return;
	}
	let uses = |ex: &naga::Arena<Expression>| {
		ex.iter().any(|(_, e)| matches!(e, Expression::As { kind: ScalarKind::Float, convert: Some(2), .. } | Expression::Literal(Literal::F16(_))))
	};
	if uses(&module.global_expressions) || module.functions.iter().any(|(_, f)| uses(&f.expressions)) || module.entry_points.iter().any(|ep| uses(&ep.function.expressions)) {
		module.types.insert(naga::Type { name: None, inner: f16 }, naga::Span::UNDEFINED);
	}
}

// naga's WGSL writer ignores member offsets, so a buffer struct whose
// SPIR-V Offsets differ from WGSL's natural layout (layout(offset = N) push
// constants of a later stage, explicit offsets, HLSL packing) would read
// the wrong bytes. Such structs get a marker name here; apply_paddings then
// adds @size to the member before each gap and, for a gap before the first
// member, padding members (accesses are by name, so they shift nothing).
struct Padding {
	name: String,
	front: u32,
	sizes: Vec<Option<u32>>,
}

fn struct_paddings(module: &mut naga::Module) -> Result<Vec<Padding>, String> {
	let mut layouter = naga::proc::Layouter::default();
	layouter.update(module.to_ctx()).map_err(|e| format!("layout: {}", e))?;
	let mut pads = Vec::new();
	let handles: Vec<_> = module.types.iter().map(|(h, _)| h).collect();
	// A struct array's ArrayStride (std140 rounds struct sizes up to 16)
	// sets the size the struct must have.
	let mut want: crate::HashMap<naga::Handle<naga::Type>, u32> = Default::default();
	for (_, t) in module.types.iter() {
		if let TypeInner::Array { base, stride, .. } = t.inner {
			if matches!(module.types[base].inner, TypeInner::Struct { .. }) {
				let w = want.entry(base).or_insert(0);
				*w = (*w).max(stride);
			}
		}
	}
	for h in handles {
		let TypeInner::Struct { members, span } = &module.types[h].inner else { continue };
		let span = &(*span).max(want.get(&h).copied().unwrap_or(0));
		if members.iter().any(|m| m.binding.is_some()) {
			continue;
		}
		let mut sizes = vec![None; members.len()];
		let mut front = 0;
		let mut pos = 0u32;
		let mut changed = false;
		for (i, m) in members.iter().enumerate() {
			let l = &layouter[m.ty];
			let at = l.alignment.round_up(pos);
			if m.offset > at {
				changed = true;
				if i == 0 {
					front = m.offset;
				} else {
					sizes[i - 1] = Some(m.offset - members[i - 1].offset);
				}
			}
			pos = m.offset.max(at) + l.size;
		}
		let align = members.iter().map(|m| layouter[m.ty].alignment).max();
		if let (Some(last), Some(align)) = (members.last(), align) {
			if *span > align.round_up(pos) && *span >= last.offset + layouter[last.ty].size {
				changed = true;
				sizes[members.len() - 1] = Some(*span - last.offset);
			}
		}
		if changed {
			let name = format!("kwvkpad{}x", h.index());
			let mut t = module.types[h].clone();
			t.name = Some(name.clone());
			replace_type(&mut module.types, h, t);
			pads.push(Padding { name, front, sizes });
		}
	}
	Ok(pads)
}

fn apply_paddings(wgsl: &mut String, pads: &[Padding]) {
	for p in pads {
		let head = format!("struct {} {{\n", p.name);
		let Some(start) = wgsl.find(&head) else { continue };
		let mut at = start + head.len();
		let mut ins = String::new();
		let (vecs, words) = (p.front / 16, p.front % 16 / 4);
		if vecs > 0 {
			let _ = writeln!(ins, "    _kwvk_pad: array<vec4<u32>, {}>,", vecs);
		}
		for i in 0..words {
			let _ = writeln!(ins, "    _kwvk_pad{}: u32,", i);
		}
		wgsl.insert_str(at, &ins);
		at += ins.len();
		for sz in &p.sizes {
			let indent = wgsl[at..].len() - wgsl[at..].trim_start().len();
			if let Some(n) = sz {
				let attr = format!("@size({}) ", n);
				wgsl.insert_str(at + indent, &attr);
			}
			match wgsl[at..].find('\n') {
				Some(e) => at += e + 1,
				None => break,
			}
		}
	}
}

// An input interface block (GLSL `in V { ... } v;`) reaches the entry point
// as one struct argument with the block's Location; WGSL wants a location
// per member: give member i location + i and drop the argument's.
// spv-in marks a switch case as falling through when its body ends in an
// if/else whose branches all return (GTK's border shader); WGSL's writer
// rejects non-empty fall-through cases. Such a body never falls through.
fn fix_switch_fallthrough(block: &mut naga::Block) {
	fn ends(b: &naga::Block) -> bool {
		match b.last() {
			Some(naga::Statement::Return { .. } | naga::Statement::Kill | naga::Statement::Break | naga::Statement::Continue) => true,
			Some(naga::Statement::If { accept, reject, .. }) => ends(accept) && ends(reject),
			Some(naga::Statement::Block(inner)) => ends(inner),
			_ => false,
		}
	}
	for st in block.iter_mut() {
		match st {
			naga::Statement::Block(b) => fix_switch_fallthrough(b),
			naga::Statement::If { accept, reject, .. } => {
				fix_switch_fallthrough(accept);
				fix_switch_fallthrough(reject);
			}
			naga::Statement::Loop { body, continuing, .. } => {
				fix_switch_fallthrough(body);
				fix_switch_fallthrough(continuing);
			}
			naga::Statement::Switch { cases, .. } => {
				for c in cases.iter_mut() {
					fix_switch_fallthrough(&mut c.body);
					if c.fall_through && !c.body.is_empty() && ends(&c.body) {
						c.fall_through = false;
					}
				}
			}
			_ => {}
		}
	}
}

// Vulkan needs Flat only on integer fragment inputs, WGSL on both sides.
fn flat_integer_varyings(module: &mut naga::Module, link: &[(u32, String, String)]) {
	let fix = |b: &mut Option<naga::Binding>, inner: &TypeInner, link: &[(u32, String, String)]| {
		if let Some(naga::Binding::Location { location, interpolation, sampling, .. }) = b {
			if matches!(inner.scalar_kind(), Some(ScalarKind::Sint | ScalarKind::Uint | ScalarKind::Bool)) {
				*interpolation = Some(naga::Interpolation::Flat);
			} else if let Some((_, i, smp)) = link.iter().find(|l| l.0 == *location) {
				// Match the other stage (opts.link): WebGPU wants equal
				// interpolation on both sides of each location.
				*interpolation = Some(match i.as_str() {
					"flat" => naga::Interpolation::Flat,
					"linear" => naga::Interpolation::Linear,
					_ => naga::Interpolation::Perspective,
				});
				*sampling = match smp.as_str() {
					"centroid" => Some(naga::Sampling::Centroid),
					"sample" => Some(naga::Sampling::Sample),
					_ => Some(naga::Sampling::Center),
				};
			}
			if *interpolation == Some(naga::Interpolation::Flat) {
				*sampling = None;
			}
		}
	};
	for ep in module.entry_points.iter_mut() {
		let mut tys = Vec::new();
		for arg in ep.function.arguments.iter_mut() {
			let inner = module.types[arg.ty].inner.clone();
			fix(&mut arg.binding, &inner, link);
			tys.push((arg.ty, link));
		}
		if let Some(r) = ep.function.result.as_mut() {
			// a fragment stage's outputs are colours, not varyings
			let link = if ep.stage == naga::ShaderStage::Fragment { &[] } else { link };
			let inner = module.types[r.ty].inner.clone();
			fix(&mut r.binding, &inner, link);
			tys.push((r.ty, link));
		}
		for (ty, link) in tys {
			let mut t = module.types[ty].clone();
			let TypeInner::Struct { members, .. } = &mut t.inner else { continue };
			for m in members.iter_mut() {
				let inner = module.types[m.ty].inner.clone();
				fix(&mut m.binding, &inner, link);
			}
			replace_type(&mut module.types, ty, t);
		}
	}
}

fn split_input_blocks(module: &mut naga::Module) {
	for ep in module.entry_points.iter_mut() {
		for arg in ep.function.arguments.iter_mut() {
			let Some(naga::Binding::Location { location, interpolation, sampling, .. }) = arg.binding else { continue };
			let mut t = module.types[arg.ty].clone();
			let TypeInner::Struct { members, .. } = &mut t.inner else { continue };
			for (i, m) in members.iter_mut().enumerate() {
				if m.binding.is_some() {
					continue;
				}
				let float = module.types[m.ty].inner.scalar_kind() == Some(ScalarKind::Float);
				m.binding = Some(naga::Binding::Location {
					location: location + i as u32,
					interpolation: if float { Some(interpolation.unwrap_or(naga::Interpolation::Perspective)) } else { Some(naga::Interpolation::Flat) },
					sampling: if float { Some(sampling.unwrap_or(naga::Sampling::Center)) } else { None },
					blend_src: None,
					per_primitive: false,
				});
			}
			replace_type(&mut module.types, arg.ty, t);
			arg.binding = None;
		}
	}
}

// WGSL has no point size: drop gl_PointSize from the entry point's result
// struct and from the values spv-in's wrapper composes for it. With opts
// pointSize it becomes a plain output at that location (points drawn as
// quads: js/core/vk-points.ts).
fn drop_point_size(module: &mut naga::Module, keep: Option<u32>) -> Result<(), String> {
	let is_ps = |b: &Option<naga::Binding>| matches!(b, Some(naga::Binding::BuiltIn(naga::BuiltIn::PointSize)));
	for ep in module.entry_points.iter_mut() {
		let Some(res) = ep.function.result.as_mut() else { continue };
		if is_ps(&res.binding) {
			return Err("gl_PointSize as the only vertex output".into());
		}
		let ty = res.ty;
		let t = &module.types[ty];
		let TypeInner::Struct { members, span } = &t.inner else { continue };
		let Some(idx) = members.iter().position(|m| is_ps(&m.binding)) else { continue };
		let mut members = members.clone();
		if let Some(location) = keep {
			members[idx].binding = Some(naga::Binding::Location { location, interpolation: Some(naga::Interpolation::Perspective), sampling: Some(naga::Sampling::Center), blend_src: None, per_primitive: false });
			let new = naga::Type { name: t.name.clone(), inner: TypeInner::Struct { members, span: *span } };
			replace_type(&mut module.types, ty, new);
			continue;
		}
		members.remove(idx);
		let new = naga::Type { name: t.name.clone(), inner: TypeInner::Struct { members, span: *span } };
		replace_type(&mut module.types, ty, new);
		for (_, e) in ep.function.expressions.iter_mut() {
			if let naga::Expression::Compose { ty: cty, components } = e {
				if *cty == ty {
					components.remove(idx);
				}
			}
		}
	}
	// Other structs (gl_PerVertex as a private variable) keep the member
	// but lose the builtin decoration, which the WGSL writer rejects.
	let fix: Vec<_> = module
		.types
		.iter()
		.filter(|(_, t)| matches!(&t.inner, TypeInner::Struct { members, .. } if members.iter().any(|m| is_ps(&m.binding))))
		.map(|(h, _)| h)
		.collect();
	for h in fix {
		let mut t = module.types[h].clone();
		if let TypeInner::Struct { members, .. } = &mut t.inner {
			for m in members.iter_mut() {
				if is_ps(&m.binding) {
					m.binding = None;
				}
			}
		}
		replace_type(&mut module.types, h, t);
	}
	Ok(())
}

// spv-in copies a compute shader's builtins (workgroup_id, ...) into
// private globals and calls the real `main` from a wrapper. Tint treats
// every private load as non-uniform, so a barrier after
// `if (row >= n) return;` on a workgroup_id-derived row fails WGSL's
// uniformity rule (llama.cpp's norm, soft_max, matmul). The wrapper is
// replaced by the inner function's body, with those globals read through
// function-local variables set from the arguments (flow-tracked by Tint).
// The private globals are still written for the helpers that read them.
fn inline_compute_main(module: &mut naga::Module) -> bool {
	use naga::{Expression, Statement};
	let mut done = false;
	for ep in module.entry_points.iter_mut() {
		let body: Vec<&Statement> = ep.function.body.iter().collect();
		// (global, argument, the cast between them: spv-in copies a builtin the
		// module declares signed, as DXC does SV_GroupIndex, through i32())
		let mut stores: Vec<(naga::Handle<naga::GlobalVariable>, u32, Option<(naga::ScalarKind, Option<u8>)>)> = Vec::new();
		let mut callee = None;
		for st in body {
			match st {
				Statement::Store { pointer, value } => {
					let ex = &ep.function.expressions;
					let (value, cast) = match ex[*value] {
						Expression::As { expr, kind, convert } => (expr, Some((kind, convert))),
						_ => (*value, None),
					};
					match (&ex[*pointer], &ex[value]) {
						(Expression::GlobalVariable(g), Expression::FunctionArgument(i)) => stores.push((*g, *i, cast)),
						// a store this rewrite would lose: the wrapper stays
						_ => return done,
					}
				}
				Statement::Call { function, arguments, result: None } if arguments.is_empty() && callee.is_none() => callee = Some(*function),
				Statement::Emit(_) | Statement::Return { value: None } => {}
				_ => return done,
			}
		}
		let Some(f) = callee else { continue };
		let mut new = module.functions[f].clone();
		new.name = ep.function.name.clone();
		new.arguments = ep.function.arguments.clone();
		new.result = None;
		let mut pre = Vec::new();
		for (g, i, cast) in stores {
			let ty = module.global_variables[g].ty;
			let l = new.local_variables.append(naga::LocalVariable { name: module.global_variables[g].name.clone(), ty, init: None }, naga::Span::UNDEFINED);
			for (_, e) in new.expressions.iter_mut() {
				if matches!(e, Expression::GlobalVariable(h) if *h == g) {
					*e = Expression::LocalVariable(l);
				}
			}
			let mut arg = new.expressions.append(Expression::FunctionArgument(i), naga::Span::UNDEFINED);
			if let Some((kind, convert)) = cast {
				arg = new.expressions.append(Expression::As { expr: arg, kind, convert }, naga::Span::UNDEFINED);
				pre.push(Statement::Emit(naga::Range::new_from_bounds(arg, arg)));
			}
			let lp = new.expressions.append(Expression::LocalVariable(l), naga::Span::UNDEFINED);
			let gp = new.expressions.append(Expression::GlobalVariable(g), naga::Span::UNDEFINED);
			pre.push(Statement::Store { pointer: lp, value: arg });
			pre.push(Statement::Store { pointer: gp, value: arg });
		}
		let mut b = naga::Block::from_vec(pre);
		b.extend_block(std::mem::take(&mut new.body));
		new.body = b;
		ep.function = new;
		done = true;
	}
	done
}

// A compute workgroup larger than the device allows (ggml hardcodes 512,
// SwiftShader's WebGPU allows 256): when the shader depends on the
// workgroup only through global_invocation_id (no local/workgroup ids, no
// workgroup memory, barriers or subgroups), shrink each axis by a power
// of two; the host multiplies the dispatch by the returned factors, which
// gives exactly the same global invocation ids.
fn fit_workgroup(wgsl: &mut String, l: [u32; 4]) -> Result<Option<[u32; 3]>, String> {
	let Some(at) = wgsl.find("@workgroup_size(") else { return Ok(None) };
	let start = at + "@workgroup_size(".len();
	let end = start + wgsl[start..].find(')').ok_or("workgroup_size")?;
	let mut size: Vec<u32> = wgsl[start..end].split(',').filter_map(|x| x.trim().trim_end_matches('u').parse().ok()).collect();
	if size.is_empty() {
		return Ok(None);
	}
	size.resize(3, 1);
	let fits = |s: &[u32]| s[0] <= l[0] && s[1] <= l[1] && s[2] <= l[2] && s[0] * s[1] * s[2] <= l[3];
	if fits(&size) {
		return Ok(None);
	}
	let what = format!(
		"workgroup size {}x{}x{} exceeds the device's limits (maxComputeWorkgroupSize {}x{}x{}, maxComputeInvocationsPerWorkgroup {})",
		size[0], size[1], size[2], l[0], l[1], l[2], l[3]
	);
	for t in ["var<workgroup>", "Barrier(", "workgroupUniformLoad"] {
		if wgsl.contains(t) {
			return Err(format!("{} and the shader uses {} (cannot split its workgroups)", what, t.trim_end_matches('(')));
		}
	}
	if uses_subgroups(wgsl) {
		return Err(format!("{} and the shader uses subgroups (cannot split its workgroups)", what));
	}
	let mut k = [1u32; 3];
	for a in 0..3 {
		while size[a] / k[a] > l[a] && size[a] % (k[a] * 2) == 0 {
			k[a] *= 2;
		}
	}
	while !fits(&[size[0] / k[0], size[1] / k[1], size[2] / k[2]]) {
		// The total still too large: halve the largest axis that can be.
		let a = (0..3).filter(|&a| size[a] % (k[a] * 2) == 0 && size[a] / k[a] > 1).max_by_key(|&a| size[a] / k[a]);
		match a {
			Some(a) => k[a] *= 2,
			None => return Err(format!("{} (not divisible by a power of two to fit)", what)),
		}
	}
	let new = format!("{}, {}, {}", size[0] / k[0], size[1] / k[1], size[2] / k[2]);
	wgsl.replace_range(start..end, &new);
	derive_workgroup_builtins(wgsl, end, [size[0], size[1], size[2]], k)?;
	Ok(Some(k))
}

// Whether WGSL uses subgroups: a subgroup or quad builtin function
// (subgroupAdd, subgroupBallot, quadSwapX, ...) or builtin value, not an
// identifier that merely contains the word (a variable named `subgroup`).
fn uses_subgroups(wgsl: &str) -> bool {
	if wgsl.contains("@builtin(subgroup_") || wgsl.contains("@builtin(num_subgroups)") {
		return true;
	}
	let b = wgsl.as_bytes();
	["subgroup", "quad"].iter().any(|w| {
		wgsl.match_indices(w).any(|(i, _)| {
			let before = i.checked_sub(1).map(|j| b[j]);
			let after = b.get(i + w.len());
			!before.is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_') && after.is_some_and(|c| c.is_ascii_uppercase())
		})
	})
}

// After a split, the entry point's local_invocation_id/index, workgroup_id
// and num_workgroups parameters are recomputed from global_invocation_id
// and the ORIGINAL local size S: local = gid % S, group = gid / S,
// num_workgroups = the split's num_workgroups / k (exact: the host
// dispatched count * k). Barriers, workgroup memory and subgroups are
// refused before this (they need the real workgroup).
fn derive_workgroup_builtins(wgsl: &mut String, from: usize, sz: [u32; 3], k: [u32; 3]) -> Result<(), String> {
	let fn_at = from + wgsl[from..].find("fn ").ok_or("entry fn")?;
	let open = fn_at + wgsl[fn_at..].find('(').ok_or("entry (")?;
	let mut depth = 0;
	let mut close = open;
	for (i, c) in wgsl[open..].char_indices() {
		match c {
			'(' => depth += 1,
			')' => {
				depth -= 1;
				if depth == 0 {
					close = open + i;
					break;
				}
			}
			_ => {}
		}
	}
	let params_text = wgsl[open + 1..close].to_string();
	let mut params: Vec<String> = Vec::new();
	let (mut cur, mut d) = (String::new(), 0);
	for c in params_text.chars() {
		match c {
			'<' | '(' => d += 1,
			'>' | ')' => d -= 1,
			_ => {}
		}
		if c == ',' && d == 0 {
			params.push(cur.trim().to_string());
			cur.clear();
		} else {
			cur.push(c);
		}
	}
	if !cur.trim().is_empty() {
		params.push(cur.trim().to_string());
	}
	let name_of = |p: &str| p.rsplit_once(')').map(|x| x.1).unwrap_or(p).split(':').next().unwrap_or("").trim().to_string();
	let derived = ["local_invocation_id", "local_invocation_index", "workgroup_id", "num_workgroups"];
	if !params.iter().any(|p| derived.iter().any(|b| p.contains(&format!("@builtin({})", b)))) {
		return Ok(());
	}
	let mut gid = params.iter().find(|p| p.contains("@builtin(global_invocation_id)")).map(|p| name_of(p));
	let mut keep: Vec<String> = Vec::new();
	let mut lets = String::new();
	let s = format!("vec3<u32>({}u, {}u, {}u)", sz[0], sz[1], sz[2]);
	for p in &params {
		if let Some(b) = derived.iter().find(|b| p.contains(&format!("@builtin({})", b))) {
			let n = name_of(p);
			let g = gid.get_or_insert_with(|| "kwvk_gid".to_string()).clone();
			let e = match *b {
				"local_invocation_id" => format!("{} % {}", g, s),
				"workgroup_id" => format!("{} / {}", g, s),
				"local_invocation_index" => format!("dot({} % {}, vec3<u32>(1u, {}u, {}u))", g, s, sz[0], sz[0] * sz[1]),
				_ => {
					keep.push("@builtin(num_workgroups) kwvk_nwg: vec3<u32>".to_string());
					format!("kwvk_nwg / vec3<u32>({}u, {}u, {}u)", k[0], k[1], k[2])
				}
			};
			let _ = writeln!(lets, "    let {} = {};", n, e);
		} else {
			keep.push(p.clone());
		}
	}
	if gid.as_deref() == Some("kwvk_gid") && !keep.iter().any(|p| p.contains("@builtin(global_invocation_id)")) {
		keep.push("@builtin(global_invocation_id) kwvk_gid: vec3<u32>".to_string());
	}
	let body = close + wgsl[close..].find('{').ok_or("entry body")? + 1;
	wgsl.insert_str(body, &format!("\n{}", lets));
	wgsl.replace_range(open + 1..close, &keep.join(", "));
	Ok(())
}

// The value of an expression made of constants (baked specialization
// constants among them) by the integer and boolean operations branches use:
// DXVK's D3D9 shaders take one bit of a constant per sampler, which says
// which of two images at one binding, a depth or a colour one, is read.
#[derive(Clone, Copy, PartialEq)]
enum ConstVal {
	B(bool),
	U(u32),
	I(i32),
}

fn const_value(h: naga::Handle<naga::Expression>, ex: &naga::Arena<naga::Expression>, consts: &naga::Arena<naga::Constant>, gexp: &naga::Arena<naga::Expression>, depth: u32) -> Option<ConstVal> {
	use naga::{BinaryOperator as Bin, Expression as E, Literal as L, MathFunction as M, ScalarKind as K, UnaryOperator as Un};
	use ConstVal::*;
	if depth > 16 {
		return None;
	}
	let get = |h| const_value(h, ex, consts, gexp, depth + 1);
	Some(match ex[h] {
		E::Literal(L::Bool(b)) => B(b),
		E::Literal(L::U32(u)) => U(u),
		E::Literal(L::I32(i)) => I(i),
		E::Constant(c) => match gexp[consts[c].init] {
			E::Literal(L::Bool(b)) => B(b),
			E::Literal(L::U32(u)) => U(u),
			E::Literal(L::I32(i)) => I(i),
			_ => return None,
		},
		E::As { expr, kind, convert: None | Some(4) } => match (get(expr)?, kind) {
			(U(u), K::Sint) => I(u as i32),
			(I(i), K::Uint) => U(i as u32),
			(v @ U(_), K::Uint) | (v @ I(_), K::Sint) => v,
			_ => return None,
		},
		E::Unary { op, expr } => match (op, get(expr)?) {
			(Un::LogicalNot, B(b)) => B(!b),
			(Un::BitwiseNot, U(u)) => U(!u),
			(Un::BitwiseNot, I(i)) => I(!i),
			(Un::Negate, I(i)) => I(i.wrapping_neg()),
			_ => return None,
		},
		E::Math { fun: M::ExtractBits, arg, arg1: Some(o), arg2: Some(n), .. } => match (get(arg)?, get(o)?, get(n)?) {
			(v, U(o), U(n)) if o < 32 && n <= 32 - o => {
				let up = 32 - n - o;
				match v {
					_ if n == 0 => match v {
						U(_) => U(0),
						I(_) => I(0),
						B(_) => return None,
					},
					U(u) => U(u << up >> (32 - n)),
					I(i) => I(i << up >> (32 - n)),
					B(_) => return None,
				}
			}
			_ => return None,
		},
		E::Binary { op, left, right } => match (op, get(left)?, get(right)?) {
			(Bin::Equal, a, b) if std::mem::discriminant(&a) == std::mem::discriminant(&b) => B(a == b),
			(Bin::NotEqual, a, b) if std::mem::discriminant(&a) == std::mem::discriminant(&b) => B(a != b),
			(Bin::LogicalAnd | Bin::And, B(a), B(b)) => B(a && b),
			(Bin::LogicalOr | Bin::InclusiveOr, B(a), B(b)) => B(a || b),
			(Bin::Less, U(a), U(b)) => B(a < b),
			(Bin::LessEqual, U(a), U(b)) => B(a <= b),
			(Bin::Greater, U(a), U(b)) => B(a > b),
			(Bin::GreaterEqual, U(a), U(b)) => B(a >= b),
			(Bin::Less, I(a), I(b)) => B(a < b),
			(Bin::LessEqual, I(a), I(b)) => B(a <= b),
			(Bin::Greater, I(a), I(b)) => B(a > b),
			(Bin::GreaterEqual, I(a), I(b)) => B(a >= b),
			(Bin::And, U(a), U(b)) => U(a & b),
			(Bin::InclusiveOr, U(a), U(b)) => U(a | b),
			(Bin::ExclusiveOr, U(a), U(b)) => U(a ^ b),
			(Bin::And, I(a), I(b)) => I(a & b),
			(Bin::InclusiveOr, I(a), I(b)) => I(a | b),
			(Bin::ExclusiveOr, I(a), I(b)) => I(a ^ b),
			(Bin::ShiftLeft, U(a), U(b)) if b < 32 => U(a << b),
			(Bin::ShiftRight, U(a), U(b)) if b < 32 => U(a >> b),
			(Bin::ShiftLeft, I(a), U(b)) if b < 32 => I(a << b),
			(Bin::ShiftRight, I(a), U(b)) if b < 32 => I(a >> b),
			_ => return None,
		},
		_ => return None,
	})
}

fn prune_constant_ifs(block: &mut naga::Block, ex: &naga::Arena<naga::Expression>, consts: &naga::Arena<naga::Constant>, gexp: &naga::Arena<naga::Expression>) {
	let value = |h: naga::Handle<naga::Expression>| match const_value(h, ex, consts, gexp, 0) {
		Some(ConstVal::B(b)) => Some(b),
		_ => None,
	};
	// a switch on a constant (DXVK's d3d9 picks a sampler's 2D, 3D or cube
	// texture, which share a binding, so): only the case it takes, as the
	// default, its breaks kept
	let int = |h: naga::Handle<naga::Expression>| match const_value(h, ex, consts, gexp, 0) {
		Some(ConstVal::I(v)) => Some(naga::SwitchValue::I32(v)),
		Some(ConstVal::U(v)) => Some(naga::SwitchValue::U32(v)),
		_ => None,
	};
	for st in block.iter_mut() {
		if let naga::Statement::Switch { selector, cases } = st {
			if let Some(v) = int(*selector) {
				if let Some(at) = cases.iter().position(|c| c.value == v).or(cases.iter().position(|c| c.value == naga::SwitchValue::Default)) {
					let mut body = naga::Block::new();
					for c in &mut cases[at..] {
						body.append(&mut c.body);
						if !c.fall_through {
							break;
						}
					}
					*cases = vec![naga::SwitchCase { value: naga::SwitchValue::Default, body, fall_through: false }];
				}
			}
		}
		if let naga::Statement::If { condition, accept, reject } = st {
			if let Some(b) = value(*condition) {
				let mut keep = std::mem::take(if b { accept } else { reject });
				prune_constant_ifs(&mut keep, ex, consts, gexp);
				*st = naga::Statement::Block(keep);
				continue;
			}
		}
		match st {
			naga::Statement::Block(b) => prune_constant_ifs(b, ex, consts, gexp),
			naga::Statement::If { accept, reject, .. } => {
				prune_constant_ifs(accept, ex, consts, gexp);
				prune_constant_ifs(reject, ex, consts, gexp);
			}
			naga::Statement::Loop { body, continuing, .. } => {
				prune_constant_ifs(body, ex, consts, gexp);
				prune_constant_ifs(continuing, ex, consts, gexp);
			}
			naga::Statement::Switch { cases, .. } => {
				for c in cases.iter_mut() {
					prune_constant_ifs(&mut c.body, ex, consts, gexp);
				}
			}
			_ => {}
		}
	}
	// Statements after one that always leaves the block (a return, break or
	// continue, also at the end of a nested block or of both branches of an
	// if) never run: dropped. Not after a discard, which in WGSL demotes the
	// invocation and goes on (the helper's derivatives need what follows).
	fn leaves(st: &naga::Statement) -> bool {
		use naga::Statement as S;
		match st {
			S::Return { .. } | S::Break | S::Continue => true,
			S::Block(b) => b.last().is_some_and(leaves),
			S::If { accept, reject, .. } => accept.last().is_some_and(leaves) && reject.last().is_some_and(leaves),
			_ => false,
		}
	}
	if let Some(k) = block.iter().position(leaves) {
		block.cull(k + 1..);
	}
}

// UniqueArena::replace panics when the new type already exists (unchanged,
// or equal to another): skip the former, give the latter a distinct name.
fn replace_type(types: &mut naga::UniqueArena<naga::Type>, h: naga::Handle<naga::Type>, mut t: naga::Type) {
	if types[h] == t {
		return;
	}
	while types.get(&t).is_some() {
		t.name = Some(format!("{}_", t.name.as_deref().unwrap_or("T")));
	}
	types.replace(h, t);
}

fn json_str(s: &mut String, v: &str) {
	s.push('"');
	for c in v.chars() {
		match c {
			'"' => s.push_str("\\\""),
			'\\' => s.push_str("\\\\"),
			'\n' => s.push_str("\\n"),
			'\r' => s.push_str("\\r"),
			'\t' => s.push_str("\\t"),
			c if (c as u32) < 0x20 => {
				let _ = write!(s, "\\u{:04x}", c as u32);
			}
			c => s.push(c),
		}
	}
	s.push('"');
}

#[cfg(test)]
mod tests {
	// KWVK_SPV=file.spv KWVK_OPTS='stage=compute' cargo test -- --nocapture
	// (native, so a naga panic shows its message and location).
	#[test]
	fn translate_file() {
		let Ok(f) = std::env::var("KWVK_SPV") else { return };
		let spv = std::fs::read(f).unwrap();
		let opts = std::env::var("KWVK_OPTS").unwrap_or_default().replace(';', "\n");
		match super::translate(&spv, &super::Opts::parse(&opts)) {
			Ok(s) => println!("{}", &s[..s.len().min(200)]),
			Err(e) => println!("error: {}", e),
		}
	}

	// flow.rs: the continue after a barrier goes (test/shaders/barriercont.comp,
	// run and compared by run.ts); the shapes it must leave alone keep theirs.
	#[test]
	fn barrier_continues() {
		let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/test/shaders/");
		let tr = |f: &str, opts: &str| super::translate(&std::fs::read(format!("{}{}", dir, f)).unwrap(), &super::Opts::parse(opts)).unwrap();
		for f in ["barriercont.comp.spv", "barriercont.comp.opt.spv"] {
			assert!(!tr(f, "stage=compute\npushGroup=1").contains("continue;"), "{}", f);
		}
		for f in ["barrierneg.comp.spv", "barrierneg.comp.opt.spv"] {
			assert!(tr(f, "stage=compute\npushGroup=1\nspec.0=0").contains("continue;"), "{}", f);
		}
	}

	// builtins.rs: a helper reading workgroup_id and num_workgroups through
	// private copies takes them as arguments (test/shaders/builtinloop.comp,
	// run and compared by run.ts); local_invocation_id is left alone.
	#[test]
	fn uniform_builtins() {
		let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/test/shaders/");
		let tr = |f: &str| super::translate(&std::fs::read(format!("{}{}", dir, f)).unwrap(), &super::Opts::parse("stage=compute\npushGroup=1")).unwrap();
		let w = tr("builtinloop.comp.spv");
		assert!(w.contains("gl_WorkGroupID_arg: vec3<u32>") && w.contains("gl_NumWorkGroups_arg: vec3<u32>"));
		let w = tr("builtinneg.comp.spv");
		assert!(w.contains("gl_NumWorkGroups_arg") && !w.contains("gl_LocalInvocationID_arg"));
	}

	// virt.rs: 512- and 1024-wide workgroups with shared memory and barriers
	// on a 256-invocation device keep their workgroup count, 256 wide
	// (test/shaders/virt.comp, run and compared by run.ts); a barrier in
	// another function or in a loop on the invocation, or a split by more
	// than 8, stays refused.
	#[test]
	fn virtual_invocations() {
		let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/test/shaders/");
		let tr = |f: &str, spec: &str| super::translate(&std::fs::read(format!("{}{}", dir, f)).unwrap(), &super::Opts::parse(&format!("stage=compute\npushGroup=1\nlimits=256,256,64,256\n{}", spec)));
		for f in ["virt.comp.spv", "virt.comp.opt.spv"] {
			for bs in [512, 1024] {
				let r = tr(f, &format!("spec.0={}", bs)).unwrap();
				assert!(r.contains("@workgroup_size(256, 1, 1)") && !r.contains("dispatchScale"), "{} {}", f, bs);
			}
		}
		let e = tr("virtneg.comp.spv", "spec.0=0").unwrap_err();
		assert!(e.contains("virtual invocations: a barrier in a function other than the entry point"), "{}", e);
		for f in ["virtneg.comp.spv", "virtneg.comp.opt.spv"] {
			let e = tr(f, "spec.0=1").unwrap_err();
			assert!(e.contains("may differ between invocations"), "{}: {}", f, e);
		}
		let e = tr("specwg.comp.spv", "spec.0=4096\nspec.1=8").unwrap_err();
		assert!(e.contains("virtual invocations: no power of two"), "{}", e);
	}

	// subgroup.rs: with subgroupSize the builtins become arithmetic on the
	// local index (test/shaders/subgroup.v13.comp, run and compared by
	// run.ts), also under virtual invocations; without it, or next to a
	// subgroup operation (subgroupneg.v13.comp), WebGPU's subgroups stay.
	#[test]
	fn subgroup_builtins() {
		let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/test/shaders/");
		let tr = |f: &str, opts: &str| super::translate(&std::fs::read(format!("{}{}", dir, f)).unwrap(), &super::Opts::parse(&format!("stage=compute\npushGroup=1\n{}", opts))).unwrap();
		for f in ["subgroup.v13.comp.spv", "subgroup.v13.comp.opt.spv"] {
			for opts in ["spec.0=64\nsubgroupSize=32", "spec.0=48\nsubgroupSize=32", "spec.0=512\nsubgroupSize=32\nlimits=256,256,64,256"] {
				let r = tr(f, opts);
				assert!(!r.contains("subgroup") && r.contains("@builtin(local_invocation_index)") && r.contains("\"requires\":[]"), "{} {}", f, opts);
			}
			assert!(tr(f, "spec.0=512\nsubgroupSize=32\nlimits=256,256,64,256").contains("@workgroup_size(256, 1, 1)"));
			assert!(tr(f, "spec.0=64").contains("\"requires\":[\"subgroups\"]"), "{}", f);
		}
		for f in ["subgroupneg.v13.comp.spv", "subgroupneg.v13.comp.opt.spv"] {
			assert!(tr(f, "subgroupSize=32").contains("\"requires\":[\"subgroups\"]"), "{}", f);
		}
	}
}
