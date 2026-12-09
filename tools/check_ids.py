import re, sys, collections

text = open(sys.argv[1], encoding="utf-8").read()
lines = text.split("\n")
issues = []

def add(kind, msg):
    issues.append(f"[{kind}] {msg}")

# ---- 定義行の収集（表の1列目がIDの行） ----
defs = collections.defaultdict(list)  # id -> [lineno]
sections = {}
cur_table = None
for i, l in enumerate(lines, 1):
    m = re.match(r"^表(\d+-\d+)　", l)
    if m:
        cur_table = m.group(1)
    m = re.match(r"^\| ((?:GOAL|BR|REQ|NFR|AC|Q|T|S)-[0-9A-Za-z]+(?:[a-z])?)((?:[〜~～][a-z])?) ", l)
    if m:
        ident, rng = m.group(1), m.group(2)
        if rng:
            base, a1 = ident[:-1], ident[-1]
            for c in range(ord(a1), ord(rng[-1]) + 1):
                defs[(cur_table, base + chr(c))].append(i)
        else:
            defs[(cur_table, ident)].append(i)

def table_rows(tab):
    return {k[1]: v for k, v in defs.items() if k[0] == tab}

# どの表がどのIDの正本か
canon = {"GOAL": "3-1", "BR": None, "REQ": "5-4", "AC": "7-1", "Q": None}
br_tabs = ["5-1", "5-2", "5-3"]
br_def = {}
for t in br_tabs:
    for k, v in table_rows(t).items():
        if k.startswith("BR-"):
            br_def.setdefault(k, []).extend((t, x) for x in v)
for k, v in br_def.items():
    if len(v) > 1:
        add("重複定義", f"{k} が業務ルール表で複数回定義: {v}")
req_def = {k: v for k, v in table_rows("5-4").items() if k.startswith("REQ-")}
ac_def = {k: v for k, v in table_rows("7-1").items() if k.startswith("AC-")}
goal_def = {k: v for k, v in table_rows("3-1").items() if k.startswith("GOAL-")}
for name, d in [("REQ", req_def), ("AC", ac_def), ("GOAL", goal_def)]:
    for k, v in d.items():
        if len(v) > 1:
            add("重複定義", f"{k} が複数行で定義: 行{v}")

# Q（付録A）、T、NFR、S は全文から行頭定義を拾う
def all_defs(prefix):
    out = collections.defaultdict(list)
    for (t, k), v in defs.items():
        if k.startswith(prefix + "-"):
            out[k].extend(v)
    return out
q_def = all_defs("Q"); nfr_def = {k:v for k,v in table_rows("5-11").items() if k.startswith("NFR-")}; s_def = all_defs("S")
t_def = {}
for i, l in enumerate(lines, 1):
    m = re.match(r"^\| (T-\d+) ", l)
    if m and i < 720:
        t_def.setdefault(m.group(1), []).append(i)
for name, d in [("Q", q_def), ("NFR", nfr_def), ("T", t_def)]:
    for k, v in d.items():
        if len(v) > 1:
            add("重複定義", f"{k} が複数行で定義: 行{v}")

# ---- 参照の展開 ----
def expand(prefix, s):
    """'AC-021b、032a〜c、084' のような列挙を展開する"""
    out = set()
    for m in re.finditer(prefix + r"-(\d{2,3}[a-z]?(?:[〜~～]\d{0,3}[a-z]?)?(?:[、,]\s*\d{2,3}[a-z]?(?:[〜~～]\d{0,3}[a-z]?)?)*)", s):
        last_num = None
        for part in re.split(r"[、,]\s*", m.group(1)):
            mm = re.fullmatch(r"(\d{2,3})?([a-z])?(?:[〜~～](\d{0,3})([a-z])?)?", part)
            if not mm:
                continue
            n1, a1, n2, a2 = mm.groups()
            if n1 is None:
                continue
            width = len(n1)
            if n2 or a2:
                if n2:
                    for n in range(int(n1), int(n2) + 1):
                        out.add(f"{prefix}-{n:0{width}d}")
                else:
                    for c in range(ord(a1 or "a"), ord(a2) + 1):
                        out.add(f"{prefix}-{n1}{chr(c)}")
            else:
                out.add(f"{prefix}-{n1}{a1 or ''}")
    return out

known = {}
known["BR"] = set(br_def); known["REQ"] = set(req_def); known["AC"] = set(ac_def)
known["GOAL"] = set(goal_def); known["Q"] = set(q_def); known["NFR"] = set(nfr_def)
known["T"] = set(t_def)
ac_bases = {re.sub(r"[a-z]$", "", a) for a in known["AC"]}

for i, l in enumerate(lines, 1):
    if "改正履歴" in l or l.startswith("| 基本版"):
        continue
    for p in ["BR", "REQ", "AC", "GOAL", "NFR"]:
        for ref in expand(p, l):
            if ref in known[p]:
                continue
            if p == "AC" and ref in ac_bases:
                continue  # 枝番を持つ基底の参照
            add("未定義参照", f"行{i}: {ref}")
    for m in re.finditer(r"(?<![A-Z])Q-(\d+)", l):
        ref = "Q-" + m.group(1)
        if ref not in known["Q"]:
            add("未定義参照", f"行{i}: {ref}")
    for m in re.finditer(r"(?<![A-Za-z])T-(\d+)", l):
        ref = "T-" + m.group(1)
        if ref not in known["T"]:
            add("未定義参照", f"行{i}: {ref}")

# ---- 表番号の参照 ----
captions = set(re.findall(r"^表(\d+-\d+)　", text, re.M))
for i, l in enumerate(lines, 1):
    for m in re.finditer(r"表(\d+-\d+)(?:[〜~～](\d+-\d+|\d+))?", l):
        for ref in [m.group(1)]:
            if ref not in captions:
                add("表番号", f"行{i}: 表{ref} は存在しない")
# 章ごとの通し番号
bych = collections.defaultdict(list)
for c in re.findall(r"^表(\d+)-(\d+)　", text, re.M):
    bych[c[0]].append(int(c[1]))
for ch, nums in bych.items():
    if nums != list(range(1, len(nums) + 1)):
        add("表番号", f"第{ch}章の表番号が通しでない: {nums}")

# ---- REQ表(5-4)のAC列 と 追跡表(10-1)のAC列 と AC表の対象列の三者照合 ----
def row_cells(lineno):
    return [c.strip() for c in lines[lineno - 1].strip().strip("|").split("|")]

req_ac = {}
for k, v in req_def.items():
    cells = row_cells(v[0])
    req_ac[k] = set().union(*[expand("AC", c) for c in cells])
trace = {}
for k, v in table_rows("10-1").items():
    cells = row_cells(v[0])
    trace[k] = set().union(*[expand("AC", c) for c in cells[3:4]] or [set()])
ac_target = {}
for k, v in ac_def.items():
    cells = row_cells(v[0])
    if len(cells) > 1:
        tgt = set()
        for p in ["BR", "REQ", "NFR", "GOAL"]:
            tgt |= expand(p, cells[1])
        tgt |= {"T-" + x for x in re.findall(r"T-(\d+)", cells[1])}
        ac_target[k] = tgt

def norm(s):
    out = set()
    for a in s:
        out.add(a)
    return out

def covers(acset, ac):
    base = re.sub(r"[a-z]$", "", ac)
    return ac in acset or base in acset

for k in sorted(req_def):
    a = req_ac.get(k, set()); b = trace.get(k)
    if b is None:
        add("追跡表", f"{k} が表10-1にない")
        continue
    if {re.sub(r'[a-z]$','',x) for x in a} != {re.sub(r'[a-z]$','',x) for x in b}:
        add("表5-4と表10-1", f"{k}: 5-4={sorted(a)} / 10-1={sorted(b)}")
for ident in list(br_def) + list(goal_def) + list(nfr_def) + list(t_def):
    if ident not in trace:
        add("追跡表", f"{ident} が表10-1にない")
# AC側の対象 と 追跡表の照合
for ac, tgts in ac_target.items():
    if "（削除）" in lines[ac_def[ac][0] - 1]:
        continue
    for t in tgts:
        if t in trace and not covers(trace[t], ac):
            add("ACの対象と表10-1", f"{ac} の対象 {t} が表10-1の{t}行に {ac} を持たない")
# 追跡表のAC が AC表で対象に挙げているか
for ident, acs in trace.items():
    for ac in acs:
        cand = [x for x in ac_def if x == ac or re.sub(r"[a-z]$", "", x) == ac]
        if not cand:
            continue
        if ident.startswith("GOAL-"):
            continue
        if not any(ident in ac_target.get(c, set()) for c in cand):
            add("表10-1とACの対象", f"表10-1の{ident}行が {ac} を挙げるが、{ac} の対象欄に{ident}がない")

# ---- 表10-3 の網羅 ----
t103 = table_rows("10-3")
cov = set()
start = [i for i, l in enumerate(lines, 1) if l.startswith("表10-3")]
if start:
    j = start[0]
    while j < len(lines) and not lines[j].startswith("表10-4") and not lines[j].startswith("## "):
        cov |= expand("AC", lines[j]); j += 1
active = {k for k, v in ac_def.items() if "（削除）" not in lines[v[0] - 1]}
for ac in sorted(active):
    if not covers(cov, ac):
        add("表10-3", f"{ac} が試験計画にない")

print(f"定義数: GOAL {len(goal_def)}, BR {len(br_def)}, REQ {len(req_def)}, NFR {len(nfr_def)}, T {len(t_def)}, AC {len(ac_def)}（有効 {len(active)}）, Q {len(q_def)}")
print(f"指摘 {len(issues)} 件")
for x in issues:
    print(x)
