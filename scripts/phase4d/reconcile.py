"""Reconcile sealed AI votes, preserve the original target denominators and export misses."""
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path
import sys

base, claude, gemini = map(Path, sys.argv[1:])
def read(f):
    return json.loads(f.read_text(encoding="utf-8-sig"))
def votes(f, pin):
    if hashlib.sha256(f.read_bytes()).hexdigest()!=pin:
        raise ValueError("Unexpected reviewer bytes")
    with f.open(encoding="utf-8-sig",newline="") as src:
        rows=list(csv.DictReader(src,strict=True))
    keyed={(r["case"],r["target"]):r["grade"] for r in rows}
    if len(rows)!=254 or len(keyed)!=254:
        raise ValueError("Incomplete or duplicate vote")
    return keyed

left=votes(claude,"785e2a1afa81505d1fda3703a4600ec7741ca78b21a237b2ccff8dab98378af0")
right=votes(gemini,"433b731cb7771cc374ae57d1e0b4d5fd2dc51e055ca9c2eec7b5f8a995bc1474")
rows=read(base/"paired/records.json")
keys={(r["case"],r["target"]) for r in rows}
if set(left)!=keys or set(right)!=keys or len(rows)!=254:
    raise ValueError("Archive and votes must align exactly")

misses=[]
for r in rows:
    key=r["case"],r["target"]
    a,b=left[key],right[key]
    if a==b:
        working=a
    elif {a,b}=={"supported","insufficient"}:
        working="insufficient"
    else:
        raise ValueError("Unresolved disagreement")
    if working!=r["working"]:
        raise ValueError("Unexpected working reference")
    if working!="supported" or r["original"]=="verified":
        continue
    bucket=r.get("mode","prose")
    action="Require a cited "+bucket+" row" if bucket!="prose" else {
        "uncited":"Obtain an explicit citation for this statement",
        "missing_source":"Retrieve the missing source before scoring",
        "unit_mismatch":"Request percentage points and recheck the sign",
        "no_matching_field":"Check date, account and metric against structured evidence"
    }[r["reason"]]
    if r.get("unitChanged"):
        action+=" and correct the drift unit to points"
    # Keep numeric text as a string when opened in a spreadsheet.
    misses.append([*key,r["start"],r["end"],"'"+r["figure"],bucket,r["reason"],action,
                   r.get("field",""),r.get("revised","not tested")])
if len(misses)!=90:
    raise ValueError("Unexpected baseline")
with (base/"misses.csv").open("w",encoding="utf8",newline="") as out:
    writer=csv.writer(out)
    writer.writerow(["case","target","utf16_start","utf16_end","display","layout","original_reason","next_action","reconstructed_field","separate_render"])
    writer.writerows(misses)

matrix=Counter((left[k],right[k]) for k in keys)
labels=sorted(set(left.values()) | set(right.values()))
n=len(keys)
observed=sum(matrix[y,y] for y in labels)/n
chance=sum(list(left.values()).count(y)*list(right.values()).count(y) for y in labels)/n**2
agreement=dict(scope="AI working labels on the same 15 development answers. No human calibration.",
               claims=n,exact=sum(matrix[y,y] for y in labels),agreement=observed,
               nominal_kappa=(observed-chance)/(1-chance),
               claude_by_gemini={y:{z:matrix[y,z] for z in labels} for y in labels},
               disagreements=sorted(k for k in keys if left[k]!=right[k]))
(base/"agreement.json").write_text(json.dumps(agreement,indent=2)+"\n",encoding="utf8")
print(agreement)
