---
name: ctf-crypto
description: "CTF 加密/哈希/签名/ZKP/PRNG/数学密码分析：RSA/AES/ECC、格/LWE/CVP、oracle、密钥派生及流/分组密码弱点。"
license: MIT
metadata:
  user-invocable: "false"
---

# CTF Cryptography

Use preinstalled local tools (`python3` with `pycryptodome`/`sympy`/`gmpy2`/`z3`/`fpylll`, `openssl`, `hashcat`, `sage` when present); do not install packages interactively during evaluation. Read only the needed supporting file below on demand.

## Quick Reference & Supporting Files

- [quick-reference.md](quick-reference.md) - One-liner triage commands, RSA/AES/ECC/PRNG/Hash/Lattice quick patterns & decision tree (load first when triaging an unknown cipher)
- [classic-ciphers.md](classic-ciphers.md) - Classic ciphers: Vigenere/Kasiski, substitution, XOR variants, OTP reuse / many-time pad, grid permutation
- [modern-ciphers.md](modern-ciphers.md) - AES (ECB/CBC/CFB/GCM nonce reuse), padding oracle, CBC-MAC/OFB-MAC, Bleichenbacher ROBOT, CRC32 forgery
- [modern-ciphers-2.md](modern-ciphers-2.md) - Hash length extension, compression oracle, OFB RNG reversal, DES weak keys, SRP bypass, square attack, Rabin parity oracle, MD5 multi-collision
- [modern-ciphers-3.md](modern-ciphers-3.md) - Custom hash reversal, sponge MITM, CBC IV forgery, SPN S-box intersection, AES-CBC UnicodeDecodeError oracle, XOR-aggregate hash bypass
- [modern-ciphers-4.md](modern-ciphers-4.md) - ChaCha20-Poly1305 nonce reuse forbidden attack, key-committing AEAD splitting, Keccak/Ascon/Gimli sponge attacks, Trivium/Grain cube attacks
- [stream-ciphers.md](stream-ciphers.md) - LFSR (Berlekamp-Massey, correlation, Galois tap recovery), RC4 bias, XOR correlation
- [rsa-attacks.md](rsa-attacks.md) - Small `e`, common modulus, Wiener, Pollard `p-1`, Hastad broadcast, Franklin-Reiter, Coppersmith (`small_roots`), Fermat/multi-prime, Manger oracle
- [rsa-attacks-2.md](rsa-attacks-2.md) - `gcd(e,phi)>1`, batch GCD, partial key (`dp/dq/qinv`), RSA-CRT fault attack, Montgomery timing, Bleichenbacher low-exponent forgery
- [ecc-attacks.md](ecc-attacks.md) - Small subgroup, invalid curve, Smart's anomalous curve, Pohlig-Hellman, ECDSA/DSA nonce reuse, Ed25519/X25519 torsion
- [dh-attacks.md](dh-attacks.md) - Finite-field DH: trivial `g`, smooth `p-1` Pohlig-Hellman, Lim-Lee small-subgroup confinement, Logjam triage
- [zkp-and-advanced.md](zkp-and-advanced.md) - ZKP, Z3 solver guide, garbled circuits, Shamir SSS, Groth16 broken setup, DV-SNARG, KZG pairing oracle
- [prng.md](prng.md) - MT19937 state/float recovery, LCG, GF(2) matrix PRNG, V8 XorShift128+, time-seeded C `srand/rand`
- [prng-attacks.md](prng-attacks.md) - MT subset-sum/constraint propagation, Java LCG MITM, backward LCG, LFSR parity, `randcrack` DSA `k`, NTP-poisoned UUID
- [historical.md](historical.md) - Historical ciphers (Lorenz SZ40/42, book cipher)
- [advanced-math.md](advanced-math.md) - Isogenies, BSGS, LLL/knapsack, Howgrave-Graham Coppersmith, quaternion RSA, `GF(2)[x]` CRT, introspective CRC
- [lattice-and-lwe.md](lattice-and-lwe.md) - LLL/BKZ/Babai, HNP from biased/partial nonces, truncated LCG, LWE/Ring-LWE/Module-LWE CVP, NTRU, GGH, orthogonal lattices
- [post-quantum.md](post-quantum.md) - ML-KEM (Kyber), ML-DSA, Falcon, Module-LWE flattening, FO failure oracle, NTT
- [exotic-crypto.md](exotic-crypto.md) - Braid group DH, tropical semiring, Paillier, Hamming interleaving, ElGamal re-encryption, Goldwasser-Micali
- [exotic-crypto-2.md](exotic-crypto-2.md) - BB-84 QKD, Paillier LSB oracle, matrix ElGamal, OSS Pollard forgery, Cayley-Purser, BIP39 partial checksum, Asmuth-Bloom CRT

## When to Pivot

- Binary/VM/obfuscated client analysis: load `leanrea` when visible, or `ctf-reverse`.
- Packet carving, disk recovery, or stego extraction before decryption: switch to `ctf-forensics`.
- Exploiting a vulnerable service after breaking crypto: switch to `ctf-pwn` or `ctf-web`.
