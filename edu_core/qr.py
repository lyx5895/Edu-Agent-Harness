"""Minimal dependency-free QR Code SVG generator (Versions 1-10, Byte mode, ECC Level L).

Used to render scannable QR codes for class-wide student submission links without external libraries or CDNs.
"""

from __future__ import annotations

# (version, total_codewords, ec_codewords_per_block, num_blocks, data_capacity_bytes, align_centers)
_VERSIONS = (
    (1, 26, 7, 1, 17, ()),
    (2, 44, 10, 1, 32, (6, 18)),
    (3, 70, 15, 1, 53, (6, 22)),
    (4, 100, 20, 1, 78, (6, 26)),
    (5, 134, 26, 1, 106, (6, 30)),
    (6, 172, 18, 2, 134, (6, 34)),
    (7, 196, 20, 2, 154, (6, 22, 38)),
    (8, 242, 24, 2, 192, (6, 24, 42)),
    (9, 292, 30, 2, 230, (6, 26, 46)),
    (10, 346, 18, 4, 271, (6, 28, 50)),
)


def _gf_mul(a: int, b: int) -> int:
    res = 0
    for _ in range(8):
        if b & 1:
            res ^= a
        hi = a & 0x80
        a = (a << 1) & 0xFF
        if hi:
            a ^= 0x1D
        b >>= 1
    return res


def _rs_encode(data: list[int], ec_len: int) -> list[int]:
    gen = [1]
    for i in range(ec_len):
        # Multiply gen by (x - alpha^i)
        alpha = 1
        for _ in range(i):
            alpha = _gf_mul(alpha, 2)
        nxt = [0] * (len(gen) + 1)
        for j, g in enumerate(gen):
            nxt[j] ^= g
            nxt[j + 1] ^= _gf_mul(g, alpha)
        gen = nxt
    rem = [0] * ec_len
    for b in data:
        factor = b ^ rem[0]
        rem = rem[1:] + [0]
        for j in range(ec_len):
            rem[j] ^= _gf_mul(gen[j + 1], factor)
    return rem


def _format_bits(mask: int) -> int:
    # ECC Level L = 01
    data = (0b01 << 3) | mask
    rem = data << 10
    for i in range(4, -1, -1):
        if (rem >> (i + 10)) & 1:
            rem ^= 0x537 << i
    return ((data << 10) | rem) ^ 0x5412


def _version_bits(ver: int) -> int:
    rem = ver << 12
    for i in range(5, -1, -1):
        if (rem >> (i + 12)) & 1:
            rem ^= 0x1F25 << i
    return (ver << 12) | rem


def qr_matrix(text: str) -> list[list[bool]]:
    payload = text.encode('utf-8')
    spec = next((v for v in _VERSIONS if len(payload) <= v[4]), None)
    if spec is None:
        raise ValueError('链接过长，无法生成二维码')
    ver, total_cw, ec_per_block, n_blocks, _cap, aligns = spec
    data_cw = total_cw - ec_per_block * n_blocks

    # Bit stream: Byte mode (0100), length (8 bits for v1-9, 16 bits for v10), payload, terminator, pad
    bits: list[int] = []

    def push(val: int, width: int):
        for i in range(width - 1, -1, -1):
            bits.append((val >> i) & 1)

    push(0b0100, 4)
    push(len(payload), 8 if ver < 10 else 16)
    for b in payload:
        push(b, 8)
    push(0, min(4, data_cw * 8 - len(bits)))
    while len(bits) % 8:
        bits.append(0)
    codewords = [sum(bits[i + k] << (7 - k) for k in range(8)) for i in range(0, len(bits), 8)]
    pad_bytes = (0xEC, 0x11)
    idx = 0
    while len(codewords) < data_cw:
        codewords.append(pad_bytes[idx % 2])
        idx += 1

    # Split into blocks and interleave data + ECC
    short_len = data_cw // n_blocks
    n_long = data_cw % n_blocks
    n_short = n_blocks - n_long
    blocks, ecs, pos = [], [], 0
    for b_idx in range(n_blocks):
        blen = short_len + (1 if b_idx >= n_short else 0)
        blk = codewords[pos : pos + blen]
        pos += blen
        blocks.append(blk)
        ecs.append(_rs_encode(blk, ec_per_block))
    stream: list[int] = []
    for i in range(short_len + (1 if n_long else 0)):
        for blk in blocks:
            if i < len(blk):
                stream.append(blk[i])
    for i in range(ec_per_block):
        for ec in ecs:
            stream.append(ec[i])

    size = ver * 4 + 17
    mat = [[False] * size for _ in range(size)]
    func = [[False] * size for _ in range(size)]

    def set_fn(r: int, c: int, val: bool):
        if 0 <= r < size and 0 <= c < size:
            mat[r][c] = val
            func[r][c] = True

    # Finder patterns + separators
    for fr, fc in ((0, 0), (0, size - 7), (size - 7, 0)):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = fr + dr, fc + dc
                if 0 <= r < size and 0 <= c < size:
                    in_outer = 0 <= dr <= 6 and 0 <= dc <= 6
                    on_border = dr in (0, 6) or dc in (0, 6)
                    in_core = 2 <= dr <= 4 and 2 <= dc <= 4
                    set_fn(r, c, in_outer and (on_border or in_core))

    # Timing patterns
    for i in range(8, size - 8):
        set_fn(6, i, i % 2 == 0)
        set_fn(i, 6, i % 2 == 0)

    # Alignment patterns
    for ar in aligns:
        for ac in aligns:
            if func[ar][ac]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    set_fn(ar + dr, ac + dc, max(abs(dr), abs(dc)) != 1)

    # Dark module + reserve format info
    set_fn(size - 8, 8, True)
    for i in range(9):
        if not func[8][i]:
            set_fn(8, i, False)
        if not func[i][8]:
            set_fn(i, 8, False)
    for i in range(size - 8, size):
        set_fn(8, i, False)
        set_fn(i, 8, False)
    if ver >= 7:
        vbits = _version_bits(ver)
        for i in range(18):
            bit = bool((vbits >> i) & 1)
            a, b = size - 11 + i % 3, i // 3
            set_fn(a, b, bit)
            set_fn(b, a, bit)

    # Place data bits with mask 0 ((r + c) % 2 == 0)
    bit_stream = [(cw >> k) & 1 for cw in stream for k in range(7, -1, -1)]
    bi, upward = 0, True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not func[r][c]:
                    bit = bool(bit_stream[bi]) if bi < len(bit_stream) else False
                    bi += 1
                    mat[r][c] = bit ^ ((r + c) % 2 == 0)
        col -= 2
        upward = not upward

    # Write format info for mask 0
    fbits = _format_bits(0)
    for i in range(6):
        mat[8][i] = bool((fbits >> (14 - i)) & 1)
    mat[8][7] = bool((fbits >> 8) & 1)
    mat[8][8] = bool((fbits >> 7) & 1)
    mat[7][8] = bool((fbits >> 6) & 1)
    for i in range(6):
        mat[5 - i][8] = bool((fbits >> (5 - i)) & 1)
    for i in range(8):
        mat[8][size - 1 - i] = bool((fbits >> i) & 1)
    for i in range(7):
        mat[size - 7 + i][8] = bool((fbits >> (14 - i)) & 1)

    return mat


def qr_svg(text: str, *, size_px: int = 168) -> str:
    """Render ``text`` as an inline SVG QR code with a 4-module quiet zone."""
    mat = qr_matrix(text)
    n = len(mat)
    q = 4
    total = n + 2 * q
    parts = [f'M{c + q},{r + q}h1v1h-1z' for r, row in enumerate(mat) for c, dark in enumerate(row) if dark]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'width="{size_px}" height="{size_px}" role="img" aria-label="作答二维码">'
        f'<rect width="100%" height="100%" fill="#fff"/>'
        f'<path fill="#1d2024" d="{"".join(parts)}"/></svg>'
    )
