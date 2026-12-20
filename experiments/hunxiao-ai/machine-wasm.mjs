import assert from "node:assert/strict";
import wabtInit from "../../node_modules/.cache/wasm-probe/node_modules/wabt/index.js";

// Isolated 9x9 copy/hash/swing microbenchmark. No combat or search.
export async function compare(boards) {
  assert(boards.length === 8 && boards.every((t) => t.a.length === 81));
  const wabt = await wabtInit();
  const wat = `(module (memory (export "memory") 1)
(func (export "copyHash") (param $src i32) (result i32)
(local $i i32)(local $h i32)(local $v i32)(local $d i32)
(memory.copy (i32.const 0) (local.get $src) (i32.const 567))
(loop $cells
(local.set $v (i32.load (i32.shl (local.get $i)(i32.const 2))))
(local.set $h (i32.add (i32.mul (i32.xor (local.get $h)(local.get $v))(i32.const 16777619))
(i32.or (i32.load8_u offset=405 (local.get $i))(i32.shl (i32.load8_u offset=486 (local.get $i))(i32.const 1)))))
(local.set $d (i32.add (local.get $d)(i32.add (local.get $v)
(i32.mul (i32.sub (i32.gt_s (local.get $v)(i32.const 0))(i32.lt_s (local.get $v)(i32.const 0)))
(i32.load8_u offset=324 (local.get $i))))))
(br_if $cells (i32.lt_u (local.tee $i (i32.add (local.get $i)(i32.const 1)))(i32.const 81))))
(i32.xor (local.get $h)(local.get $d))))`;
  const {
    instance: {
      exports: { memory, copyHash },
    },
  } = await WebAssembly.instantiate(
    wabt.parseWat("bench", wat).toBinary({}).buffer,
  );
  const frames = boards.map((t, k) => {
    const buf = new Uint8Array(567);
    new Int32Array(buf.buffer, 0, 81).set(t.a);
    buf.set(t.p, 324);
    buf.set(t.spent, 405);
    buf.set(t.counter, 486);
    new Uint8Array(memory.buffer, 1024 + k * 1024, 567).set(buf);
    return buf;
  });
  const out = new Uint8Array(567),
    a = new Int32Array(out.buffer, 0, 81),
    input = new Uint8Array(memory.buffer, 12288, 567);
  function js(i) {
    out.set(frames[i]);
    let h = 0,
      d = 0;
    for (let k = 0; k < 81; k++) {
      d += a[k] + Math.sign(a[k]) * out[324 + k];
      h = Math.imul(h ^ a[k], 16777619) + (out[405 + k] | (out[486 + k] << 1));
    }
    return h ^ d;
  }
  function wasm(i) {
    return copyHash(1024 + i * 1024);
  }
  function bridge(i) {
    input.set(frames[i]);
    return copyHash(12288);
  }
  for (let i = 0; i < 8; i++) {
    assert.equal(js(i), wasm(i));
    assert.equal(js(i), bridge(i));
  }
  let expected;
  for (let f of [js, wasm, bridge]) {
    let times = [],
      check = 0;
    for (let r = 0; r < 6; r++) {
      let start = performance.now();
      for (let j = 0; j < 400000; j++) check = (check + f(j & 7)) | 0;
      times.push(Math.round(performance.now() - start));
    }
    expected ??= check;
    assert.equal(check, expected);
    console.log(f.name, times, check);
  }
}
