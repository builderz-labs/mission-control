# Import a Crust replay receipt for manual review

This optional example prepares a comment for an existing Mission Control task.
It does not execute Crust, launch an agent, change the task state, or attach a
verification badge. The tool summarizes a reported local replay; it does not
independently validate the numeric results or the ELF contents.

## Try the public example

1. Save the [pinned public Crust fixture receipt](https://raw.githubusercontent.com/Solizardking/Crust/2345bcda58620082a3b9cd96cdd43a7cbfd4ac36/examples/solana-practice/replay-receipt.json)
   as `receipt.json`. Do not use private inputs for this example.
2. From Mission Control's repo root, run:

   ```sh
   node examples/crust/summarize-receipt.mjs receipt.json
   node --test examples/crust/summarize-receipt.test.mjs
   ```

3. Inspect the generated JSON. Paste its `content` into a task comment in the
   UI, or have an authorized operator submit that JSON to the existing
   `POST /api/tasks/{id}/comments` endpoint using their workspace credentials.
   The example never handles credentials or makes network requests.

The printed receipt digest identifies the exact bytes read. The reported ELF
digest is a field in that receipt; this script does not read or verify an ELF.
No Crust code or binary is bundled. Crust remains a separate project under
its own terms.

## Proposed independent review

Would the Mission Control maintainers be open to reviewing this narrow
receipt-to-task integration? In particular, we'd welcome feedback on whether
a manual task comment is the right way to preserve review provenance without
implying an Aegis pass, and whether the example fails clearly on malformed
or out-of-scope input. If you also want to reproduce Crust independently,
start from the [pinned offline practice lab](https://github.com/Solizardking/Crust/tree/2345bcda58620082a3b9cd96cdd43a7cbfd4ac36/examples/solana-practice).
Reviewing this adapter is not an audit or endorsement of the Crust compiler.

[Independent Crust reproduction and private reporting guide](INDEPENDENT-REVIEW.md).
