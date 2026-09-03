// Funding-graph tracing.
//
// Answers one question: how many funding hops is this holder from the deployer.
// That is what the team and insider_linked labels are built on.

// BFS outward from the deployer over funding edges.
// funderMap is { wallet: funder }, inverted here so we walk deployer to funded.
export function deployerHops(deployer, funderMap, maxHops = 5) {
  const children = new Map();
  for (const [wallet, funder] of Object.entries(funderMap)) {
    if (!funder) continue;
    if (!children.has(funder)) children.set(funder, []);
    children.get(funder).push(wallet);
  }

  const hops = { [deployer]: 0 };
  const queue = [deployer];
  while (queue.length) {
    const node = queue.shift();
    if (hops[node] >= maxHops) continue;
    for (const kid of children.get(node) ?? []) {
      if (hops[kid] === undefined) {
        hops[kid] = hops[node] + 1;
        queue.push(kid);
      }
    }
  }
  return hops;
}
