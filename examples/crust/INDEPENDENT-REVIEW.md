# Independent Crust reproduction and private reporting

This is a voluntary review of a pinned public preview. No access to the
maintainer's E2B team, GitHub App, wallet, CI secrets, or private repos is needed.
Do not run on an operator laptop with production credentials or against live
services. Ask the owner to agree on extra scope before expanding the review.

## Set up a disposable reviewer environment

Use a fresh VM under the reviewer's control, with no mounted host credentials,
wallet files or cloud metadata access. Acquire the public source and pinned
toolchain/dependencies first. Review the build and replay entrypoints, record
dependency versions and isolate the VM from the network before executing them.
Do not enter API keys, seeds, payment data or private witnesses.

```sh
git clone https://github.com/Solizardking/Crust.git
cd Crust
git switch --detach 2345bcda58620082a3b9cd96cdd43a7cbfd4ac36
git rev-parse HEAD
python3 -m venv .venv-review
. .venv-review/bin/activate
python -m pip install --only-binary=:all: -r native/requirements-replay.txt -r requirements-pq.txt
```

## Reproduce both evidence lanes separately

After tooling is installed, disconnect network access. Run from the Crust root:

```sh
OUT=$(mktemp -d)
python -m native.solana_practice --out "$OUT/lifecycle.json"
python -m crustcli compile stdlib/token.crust --target sbpf-token --out "$OUT/transfer.so"
bash native/check_ctc1_certificate.sh stdlib/token.crust "$OUT/transfer.so" "$OUT/scoped-proof"
```

- **Lifecycle:** 3,312-byte ELF, SHA-256 `b47a59494be324c71f6ddfa15d54e76e1d00f21e576dd361f3122a61108673a3`. Compare the 15 local lifecycle cases, ending balances and supply, and 32 policy scenarios with the checked-in receipt. The optional SDK source was supplied to the checked-in run; its provenance field differs when omitted. The lifecycle replay is not executable refinement.
- **Scoped proof:** Install official Lean 4.36.0 before disabling network access. The certificate targets the separate 880-byte CTC1 transfer ELF, SHA-256 `3dcd429c04de41885be6747ee3b79aa0c55a5a2dd14e0aae2d3753dea1f20793`. Read the actual theorem and record its assumptions: decoded fixed-layout input, modeled opcodes, aligned non-duplicate account serialization, and trusted loader and Lean kernel. It does not cover the lifecycle ELF, CPI, fees, deployed account state or PQ transaction authorization.

Ask for a reviewer-authored report with their source revision, toolchain,
artifact hashes, verdicts, trusted assumptions, and any recommended fixes.
Keep suspected vulnerabilities and unpublished findings private. Use
[Crust's security reporting policy](https://github.com/Solizardking/Crust/blob/2345bcda58620082a3b9cd96cdd43a7cbfd4ac36/SECURITY.md).
Do not attach raw logs or findings to a public PR; agree on a private reporting
channel with the owner. Any public summary, attribution and disclosure timing
should be agreed separately. Reviewing the Mission Control example does not
in itself constitute an independent audit of Crust.
