/** Portable CPU scorer for the browser worker's Hunxiao candidate ranking. */

export interface HexPolicyPosition {
  readonly observation: ArrayLike<number>;
  readonly global: ArrayLike<number>;
  readonly candidates: readonly ArrayLike<number>[];
}

interface Linear {
  readonly inputWidth: number;
  readonly outputWidth: number;
  readonly weights: Float32Array;
  readonly bias: Float32Array | undefined;
}

interface LayerNorm {
  readonly scale: Float32Array;
  readonly bias: Float32Array;
}

const COLUMNS = 9;
const CELLS = COLUMNS * COLUMNS;
const CHANNELS = 20;
const GLOBAL_FEATURES = 12;
const CANDIDATE_FEATURES = 16;
const DIRECTION_COUNT = 6;
const MESSAGE_FACTOR = 1 / Math.sqrt(DIRECTION_COUNT);

function neighbours(): Int16Array {
  const even = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 0]] as const;
  const odd = [[-1, -1], [0, -1], [1, 0], [0, 1], [-1, 1], [-1, 0]] as const;
  const table = new Int16Array(CELLS * DIRECTION_COUNT).fill(-1);
  for (let cell = 0; cell < CELLS; cell++) {
    const column = cell % COLUMNS;
    const row = Math.floor(cell / COLUMNS);
    const offsets = row % 2 === 0 ? even : odd;
    for (const [direction, [columnOffset, rowOffset]] of offsets.entries()) {
      const adjacentColumn = column + columnOffset;
      const adjacentRow = row + rowOffset;
      if (adjacentColumn >= 0 && adjacentColumn < COLUMNS && adjacentRow >= 0 && adjacentRow < COLUMNS) {
        table[cell * DIRECTION_COUNT + direction] = adjacentRow * COLUMNS + adjacentColumn;
      }
    }
  }
  return table;
}

const NEIGHBOURS = neighbours();

function linear(layer: Linear, input: Float32Array, offset: number, output: Float32Array, outputOffset = 0): void {
  const { inputWidth, outputWidth, weights, bias } = layer;
  const vectorLength = inputWidth - inputWidth % 4;
  for (let channel = 0; channel < outputWidth; channel++) {
    const weightOffset = channel * inputWidth;
    let value = bias?.[channel] ?? 0;
    let second = 0;
    let third = 0;
    let fourth = 0;
    let index = 0;
    // Independent accumulators shorten the dependency chain in the CPU dot product.
    for (; index < vectorLength; index += 4) {
      value += weights[weightOffset + index]! * input[offset + index]!;
      second += weights[weightOffset + index + 1]! * input[offset + index + 1]!;
      third += weights[weightOffset + index + 2]! * input[offset + index + 2]!;
      fourth += weights[weightOffset + index + 3]! * input[offset + index + 3]!;
    }
    for (; index < inputWidth; index++) {
      value += weights[weightOffset + index]! * input[offset + index]!;
    }
    output[outputOffset + channel] = value + second + third + fourth;
  }
}

function gelu(value: number): number {
  // erf approximation for exact GELU; absolute erf error is below 1.5e-7.
  const x = Math.abs(value) * Math.SQRT1_2;
  const t = 1 / (1 + 0.3275911 * x);
  const tail = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t
    + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * value * (value < 0 ? tail : 2 - tail);
}

function activate(data: Float32Array, offset: number, count: number): void {
  const limit = offset + count;
  for (let index = offset; index < limit; index++) data[index] = gelu(data[index]!);
}

function normalize(layer: LayerNorm, input: Float32Array, start: number, output: Float32Array, offset: number): void {
  const count = layer.scale.length;
  let mean = 0;
  for (let index = 0; index < count; index++) mean += input[start + index]!;
  mean /= count;
  let squared = 0;
  for (let index = 0; index < count; index++) {
    const delta = input[start + index]! - mean;
    squared += delta * delta;
  }
  const invStandardDeviation = 1 / Math.sqrt(squared / count + 1e-5);
  for (let index = 0; index < count; index++) {
    output[offset + index] = (input[start + index]! - mean) * invStandardDeviation * layer.scale[index]! + layer.bias[index]!;
  }
}

function pool(cells: Float32Array, width: number, global: ArrayLike<number>, output: Float32Array): void {
  for (let channel = 0; channel < width; channel++) {
    let total = 0;
    let maximum = -Infinity;
    for (let cell = 0; cell < CELLS; cell++) {
      const value = cells[cell * width + channel]!;
      total += value;
      if (value > maximum) maximum = value;
    }
    output[channel] = total / CELLS;
    output[channel + width] = maximum;
  }
  output.set(global, 2 * width);
}

function candidateCell(candidate: ArrayLike<number>, offset: number, width: number): number {
  const column = candidate[offset]!;
  const row = candidate[offset + 1]!;
  if (column < 0 || row < 0) return -1;
  return (Math.round(Math.min(1, row) * (COLUMNS - 1)) * COLUMNS + Math.round(Math.min(1, column) * (COLUMNS - 1))) * width;
}

export function createHexPolicy(buffer: ArrayBuffer) {
  const header = new DataView(buffer);
  if (header.byteLength < 8 || header.byteLength % 4 !== 0 || header.getUint32(0) !== 0x4e4c5031) {
    throw new Error("Invalid Hunxiao policy weight format");
  }
  const width = header.getUint16(4, true);
  const blockCount = header.getUint16(6, true);
  if (width < 8 || width > 128 || blockCount < 1 || blockCount > 8) throw new Error("Unsupported Hunxiao policy size");
  // The exporter writes little-endian IEEE 754 weights.
  const isLittleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
  const packed = isLittleEndian ? new Float32Array(buffer, 8) : Float32Array.from(
    { length: (buffer.byteLength - 8) / 4 }, (_, index) => header.getFloat32(8 + index * 4, true)
  );
  let cursor = 0;
  const borrow = (count: number) => {
    const start = cursor;
    cursor += count;
    if (cursor > packed.length) throw new Error("Truncated Hunxiao policy weights");
    return packed.subarray(start, cursor);
  };
  const norm = (): LayerNorm => ({ scale: borrow(width), bias: borrow(width) });
  const dense = (inputWidth: number, outputWidth: number, withBias = true): Linear => ({
    inputWidth, outputWidth, weights: borrow(inputWidth * outputWidth), bias: withBias ? borrow(outputWidth) : undefined
  });
  const contextWidth = 2 * width + GLOBAL_FEATURES;
  const stem = dense(CHANNELS, width);
  const blocks = Array.from({ length: blockCount }, () => ({
    normalNeighbours: norm(), self: dense(width, width, false),
    direction: Array.from({ length: DIRECTION_COUNT }, () => dense(width, width, false)),
    messageBias: borrow(width), normalMlp: norm(), up: dense(width, 2 * width), down: dense(2 * width, width),
    contextInput: dense(contextWidth, width), contextOutput: dense(width, width)
  }));
  const encoder = dense(contextWidth, width);
  const boardNorm = norm();
  const policyInput = dense(4 * width + CANDIDATE_FEATURES, 128);
  const policyMiddle = dense(128, 64);
  const policyOutput = dense(64, 1);
  if (cursor !== packed.length) throw new Error("Unexpected Hunxiao policy weight payload");

  const observation = new Float32Array(CELLS * CHANNELS);
  const cells = new Float32Array(CELLS * width);
  const neighbourhoods = new Float32Array(cells.length);
  const contextFeatures = new Float32Array(contextWidth);
  const message = new Float32Array(width);
  const directionMessage = new Float32Array(width);
  const hidden = new Float32Array(2 * width);
  const local = new Float32Array(width);
  const candidateFeatures = new Float32Array(policyInput.inputWidth);
  const policyHidden = new Float32Array(policyInput.outputWidth);
  const policyMiddleHidden = new Float32Array(policyMiddle.outputWidth);

  return {
    score(position: HexPolicyPosition): Float32Array {
      if (position.observation.length !== CELLS * CHANNELS || position.global.length !== GLOBAL_FEATURES) {
        throw new Error("Hunxiao policy inputs do not match its feature geometry");
      }
      observation.set(position.observation);
      for (let cell = 0; cell < CELLS; cell++) linear(stem, observation, cell * CHANNELS, cells, cell * width);
      activate(cells, 0, cells.length);
      for (const block of blocks) {
        for (let cell = 0; cell < CELLS; cell++) {
          const offset = cell * width;
          normalize(block.normalNeighbours, cells, offset, neighbourhoods, offset);
        }
        for (let cell = 0; cell < CELLS; cell++) {
          const offset = cell * width;
          linear(block.self, neighbourhoods, offset, message);
          local.fill(0);
          for (let direction = 0; direction < DIRECTION_COUNT; direction++) {
            const adjacent = NEIGHBOURS[cell * DIRECTION_COUNT + direction]!;
            if (adjacent < 0) continue;
            linear(block.direction[direction]!, neighbourhoods, adjacent * width, directionMessage);
            for (let channel = 0; channel < width; channel++) local[channel] = local[channel]! + directionMessage[channel]!;
          }
          for (let channel = 0; channel < width; channel++) {
            const cell = offset + channel;
            cells[cell] = cells[cell]! + gelu(message[channel]! + MESSAGE_FACTOR * local[channel]! + block.messageBias[channel]!);
          }
          normalize(block.normalMlp, cells, offset, local, 0);
          linear(block.up, local, 0, hidden);
          activate(hidden, 0, hidden.length);
          linear(block.down, hidden, 0, local);
          for (let channel = 0; channel < width; channel++) cells[offset + channel] = cells[offset + channel]! + local[channel]!;
        }
        pool(cells, width, position.global, contextFeatures);
        linear(block.contextInput, contextFeatures, 0, local);
        activate(local, 0, local.length);
        linear(block.contextOutput, local, 0, message);
        for (let offset = 0; offset < cells.length; offset += width) {
          for (let channel = 0; channel < width; channel++) cells[offset + channel] = cells[offset + channel]! + message[channel]!;
        }
      }

      pool(cells, width, position.global, contextFeatures);
      linear(encoder, contextFeatures, 0, local);
      activate(local, 0, local.length);
      normalize(boardNorm, local, 0, candidateFeatures, 0);
      const logits = new Float32Array(position.candidates.length);
      for (const [index, candidate] of position.candidates.entries()) {
        if (candidate.length !== CANDIDATE_FEATURES) throw new Error("Invalid Hunxiao candidate feature count");
        const source = candidateCell(candidate, 5, width);
        const target = candidateCell(candidate, 7, width);
        for (let channel = 0; channel < width; channel++) {
          const from = source < 0 ? 0 : cells[source + channel]!;
          const to = target < 0 ? 0 : cells[target + channel]!;
          candidateFeatures[width + channel] = from;
          candidateFeatures[2 * width + channel] = to;
          candidateFeatures[3 * width + channel] = to - from;
        }
        candidateFeatures.set(candidate, 4 * width);
        linear(policyInput, candidateFeatures, 0, policyHidden);
        activate(policyHidden, 0, policyHidden.length);
        linear(policyMiddle, policyHidden, 0, policyMiddleHidden);
        activate(policyMiddleHidden, 0, policyMiddleHidden.length);
        linear(policyOutput, policyMiddleHidden, 0, logits, index);
      }
      return logits;
    }
  };
}
