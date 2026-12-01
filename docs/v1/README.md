# V1 documents (historical)

These documents describe the **first version** of the contract (V1), whose
Mainnet instance is `CAW6KECQMHRTX2GS3JVHWBMOB5JNNOHNOCE635RQS4SWJ72YF56EUPRX`.
They are kept for reference only and do **not** describe the contract on
`main`. In V1 the oracle account could rotate its own keys and the drand key,
so the operator was a trusted party; V2 removed that.

- The V1 code (contract, worker, deploy scripts) is on the
  [`v1` branch](https://github.com/NibrasD/Stellar-VRF/tree/v1). A V1 worker
  must run from that branch, never from `main`.
- For the current contract read [`../V2_SECURITY_MODEL.md`](../V2_SECURITY_MODEL.md),
  [`../SECURITY_REVIEW_V2.md`](../SECURITY_REVIEW_V2.md) and
  [`../MAINNET_LAUNCH.md`](../MAINNET_LAUNCH.md).

Links between these files and to scripts that no longer exist on `main` may
be broken here; they resolve on the `v1` branch.
