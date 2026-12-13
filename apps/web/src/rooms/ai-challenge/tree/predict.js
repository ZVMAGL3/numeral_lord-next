export function predict(models, x) {
  let sum = 0;
  for (const [w, b, u, c, v, d] of models) {
    const a = new Float64Array(b.length);
    for (let i = 0; i < a.length; i++) {
      let z = b[i];
      for (let j = 0; j < x.length; j++)
        z += x[j] * w[i][j];
      a[i] = Math.max(0, z);
    }
    let logit = d[0];
    for (let i = 0; i < c.length; i++) {
      let z = c[i];
      for (let j = 0; j < a.length; j++)
        z += a[j] * u[i][j];
      logit += v[0][i] * Math.max(0, z);
    }
    sum += 1 / (1 + Math.exp(-logit));
  }
  return sum / models.length;
}
