# PhantomX PHR-256-YP Adapter

PoW algorithm adapter for PhantomX Mining Pool, based on the upstream PHR-256-YP source.

## Algorithm
- **PHR-256-YP** (YesPower-style, stateless consensus PoW used to hash the 80-byte block header).
- Default parameters: 1 MiB dataset, 32 rounds, personalization `PHR`.
- Reference implementation: `phr_yp.cpp` / `phr_yp.h` (self-contained, no OpenSSL).
- Output: 32-byte big-endian digest. Target comparison: `hash <= target` (big-endian integer).

## Files
- `phr_yp.h`, `phr_yp.cpp`: original hashing implementation (unchanged).
- `phr_hash.cpp`: CLI helper for the pool (stdin/stdout server mode and one-shot mode).
- `phr_yp_selftest.cpp`: official test vectors.
- `phr_yp_ref.py`: Python reference (slow, used for vector verification).
- `CMakeLists.txt`: helper build.

## Build
```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
./build/phr_yp_selftest
```

Windows (MSVC):
```powershell
cmake -S . -B build
cmake --build build --config Release
.\build\Release\phr_yp_selftest.exe
```

## Pool helper protocol
- Input: `H <id> <header_hex>`
- Output: `H <id> <hash_hex>` or `H <id> err`
- `Q` to quit.

The header is an 80-byte serialized block header (Bitcoin format: nVersion LE, hashPrevBlock 32, hashMerkleRoot 32, nTime LE, nBits LE, nNonce LE). The returned hash is the PHR-256-YP big-endian digest; the PhantomX node stores the PoW hash as an internal little-endian uint256 (byte-reversed from the digest) for internal target comparison, while share/pool validation uses the big-endian digest against the big-endian target.
