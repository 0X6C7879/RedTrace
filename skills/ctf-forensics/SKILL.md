---
name: ctf-forensics
description: "CTF 磁盘/内存/coredump/日志/PCAP/容器/注册表取证、隐写/PDF、音频/信号/侧信道及删除文件/凭据恢复。"
license: MIT
metadata:
  user-invocable: "false"
---

# CTF Forensics & Blockchain

Use preinstalled local tools (`file`, `exiftool`, `binwalk`, `strings`, `tshark`, `fls`/`icat`, `vol`, `zsteg`, `steghide`, `ffmpeg`, `john`, `python3`); do not install packages interactively during evaluation. Read only the needed supporting file below on demand.

## Quick Reference & Supporting Files

- [quick-reference.md](quick-reference.md) - Quick start triage commands, log/PCAP/memory/disk/stego/archive/blockchain one-liners (load first for general forensics triage)
- [network.md](network.md) - Network forensics: tcpdump/Wireshark/PCAP, TLS keylog & coredump master key extraction, SMB3 decryption, HTTP upload exfil, split archive reassembly
- [network-advanced.md](network-advanced.md) - Packet timing channels, NTLMv2 cracking, TCP flag / DNS / ICMP covert channels, multi-layer PCAP XOR+ZIP, SMB RID recycling, Timeroasting, dnscat2, RADIUS
- [peripheral-capture.md](peripheral-capture.md) - USB HID mouse/pen/keyboard capture decoding, LED Morse exfil, Bluetooth RFCOMM reassembly
- [disk-and-memory.md](disk-and-memory.md) - Volatility3, disk mounting/carving, VM/OVA/VMDK/snapshots, coredumps, Docker/Android/cloud forensics, TrueCrypt/VeraCrypt
- [disk-advanced.md](disk-advanced.md) - Deleted partitions, ZFS/GPT/VMDK sparse, APFS snapshots, RAID5 XOR, HFS+ resource forks, Kyoto Cabinet, SQLite edit history
- [disk-recovery.md](disk-recovery.md) - LUKS master key, PRNG timestamp seed, VBA macro binary, XFS/BTRFS/FAT16/ext2 deleted/orphaned recovery, corrupted ZIP repair
- [windows.md](windows.md) - Windows registry, SAM, event logs, recycle bin, NTFS ADS, USN journal, PowerShell history, Defender MPLog, WMI persistence, Amcache
- [linux-forensics.md](linux-forensics.md) - Log analysis, Docker image forensics, Chrome/Firefox artifacts, Git reflog/fsck/corrupted blob recovery, KeePass v4, Python in-memory recovery
- [steganography.md](steganography.md) - Binary border stego, PDF multi-layer, SVG keyframes, PNG/GIF overlays, GZSteg, Kitty/ANSI stego, autostereogram, curved QR
- [stego-image.md](stego-image.md) - JPEG DQT/DCT/slack/thumbnail stego, BMP bitplane QR, PNG palette, pixel permutation, RGB parity
- [stego-advanced.md](stego-advanced.md) - Audio/signal stego: FFT, DTMF, SSTV+LSB, DotCode, multi-track subtraction, DeepSound, spectrogram QR
- [stego-advanced-2.md](stego-advanced-2.md) - Video frame averaging/accumulation, reversed audio, JPEG XL, Arnold's Cat Map, MJPEG trailing bytes, PDF xref covert channel
- [signals-and-hardware.md](signals-and-hardware.md) - VGA/HDMI/DisplayPort decoding, Saleae Logic UART, Flipper Zero `.sub`, DPA power side-channel, acoustic side-channel, CD audio CIRC, input_event keylogger
- [3d-printing.md](3d-printing.md) - 3D printing forensics (PrusaSlicer binary G-code, QOIF, heatshrink)

## When to Pivot

- Recovered encrypted blob needing RSA/AES/lattice cryptanalysis: switch to `ctf-crypto`.
- Web app backup or API dump whose core issue is web logic: switch to `ctf-web`.
- Compiled binary, packed sample, or firmware needing disassembly/analysis: load `leanrea` when visible, or `ctf-reverse`.
