"""One JSON line per batch. Only local NLZero checkpoints are accepted."""
import json
import sys
from pathlib import Path
import torch
from hex_model import HexPolicyValueNet, position_batch

torch.set_num_threads(1)
device = torch.device(sys.argv[1])
folder = Path(sys.argv[2])
torch.manual_seed(int(sys.argv[3]))
fingerprint = sys.argv[4]
model = HexPolicyValueNet(width=24, blocks=2).to(device)
optimizer = torch.optim.AdamW(model.parameters(), lr=0.001)
version = 0
if len(sys.argv) > 5:
    data = torch.load(sys.argv[5], map_location="cpu", weights_only=True)
    if data["rules"] != fingerprint or data["schema"] != "zero-v1":
        raise ValueError("Incompatible checkpoint")
    model.load_state_dict(data["model"])
    optimizer.load_state_dict(data["optimizer"])
    version = data["version"]
    torch.set_rng_state(data["rng"])


def run(request):
    global version
    rows = request["rows"]
    if request["op"] == "predict":
        model.eval()
        with torch.no_grad():
            logits, values = model(*position_batch(rows, device))
            return [dict(policy=p[:len(r["candidates"])], value=v)
                    for p, v, r in zip(logits.softmax(1).tolist(), values.tolist(), rows)]
    if request["op"] != "train" or not rows:
        raise ValueError("Expected completed games")
    model.train()
    losses = []
    for batch in torch.randperm(len(rows)).split(64):
        samples = [rows[i] for i in batch.tolist()]
        logits, values = model(*position_batch(samples, device))
        targets = torch.zeros_like(logits)
        for i, row in enumerate(samples):
            targets[i, :len(row["policy"])] = torch.tensor(row["policy"], device=device)
        outcome = torch.tensor([s["result"] for s in samples], device=device, dtype=torch.float32)
        policy_loss = -(targets * logits.log_softmax(1)).sum(1).mean()
        value_loss = (values - outcome).square().mean()
        optimizer.zero_grad()
        (policy_loss + value_loss).backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1, error_if_nonfinite=True)
        optimizer.step()
        losses.append([policy_loss.item(), value_loss.item()])
    version += 1
    path = folder / f"zero-{version}.pt"
    with path.open("xb") as stream:
        torch.save(dict(model=model.state_dict(), optimizer=optimizer.state_dict(),
                        rng=torch.get_rng_state(), rules=fingerprint, schema="zero-v1",
                        version=version), stream)
    return dict(version=version, steps=len(losses), meanPolicyValueLoss=torch.tensor(losses).mean(0).tolist())


for line in sys.stdin:
    print(json.dumps(run(json.loads(line)), allow_nan=False), flush=True)
