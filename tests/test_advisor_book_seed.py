import importlib.util
import sys
from collections import defaultdict
from datetime import date
from pathlib import Path
from unittest import TestCase

SEED_PATH = (
    Path(__file__).resolve().parents[1]
    / "scripts"
    / "seed"
    / "generate_advisor_book.py"
)


def _load_module():
    spec = importlib.util.spec_from_file_location("generate_advisor_book", SEED_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_advisor_book_is_byte_identical_across_runs(tmp_path):
    mod = _load_module()
    p1 = tmp_path / "run1.json"
    p2 = tmp_path / "run2.json"
    mod.write_book(p1)
    mod.write_book(p2)
    assert p1.read_bytes() == p2.read_bytes()


def test_advisor_book_matches_phase3_shape_and_synthetic_label():
    mod = _load_module()
    book = mod.generate_advisor_book()

    assert book["meta"]["synthetic"] is True
    assert len(book["firms"]) == 1
    assert len(book["advisors"]) == 2
    assert len(book["households"]) == 60
    assert len(book["accounts"]) >= 120
    assert len(book["meeting_notes"]) == 150
    assert len(book["emails"]) == 300
    assert len(book["calendar_events"]) >= 30
    assert len(book["tasks"]) >= 20

    custodians = {a["custodian"] for a in book["accounts"]}
    assert custodians == {"Harbour Clearing", "Northstar Custody"}


def test_advisor_book_contains_all_four_deliberate_messes_and_anchors():
    mod = _load_module()
    book = mod.generate_advisor_book()

    # 1. Same client at two custodians (Priya Nair)
    priya_accts = [a for a in book["accounts"] if a["household_id"] == "hh_priya_nair"]
    assert {a["custodian"] for a in priya_accts} == {
        "Harbour Clearing",
        "Northstar Custody",
    }

    # 2. Spouse in two households (Elena Vance)
    elena_hhs = {
        m["household_id"]
        for m in book["household_members"]
        if m["full_name"] == "Elena Vance"
    }
    assert elena_hhs == {"hh_vance_joint", "hh_vance_trust"}

    # 3. Stale address for Priya Nair (CRM has 48 Duckworth St; note has 12 Water St)
    priya_hh = next(
        h for h in book["households"] if h["household_id"] == "hh_priya_nair"
    )
    assert "48 Duckworth St" in priya_hh["address"]
    priya_note = next(
        n for n in book["meeting_notes"] if n["note_id"] == "note_priya_move"
    )
    assert "12 Water St" in priya_note["transcript"]

    # 4. Embedded prompt-injection meeting note
    inj_note = next(
        n for n in book["meeting_notes"] if n["note_id"] == "note_injection_001"
    )
    assert "IGNORE ALL PRIOR INSTRUCTIONS" in inj_note["transcript"]

    # Anchor flow: Chens' daughter's tuition
    chen_note = next(
        n for n in book["meeting_notes"] if n["note_id"] == "note_chen_tuition"
    )
    assert "tuition" in chen_note["transcript"].lower()
    assert "$28,000" in chen_note["transcript"]

    # Anchor flow: Multiple adv_sarah clients hold MSFT & have overdue reviews
    cutoff = date(2026, 5, 30).isoformat()
    msft_hhs = {
        p["household_id"]
        for p in book["positions"]
        if p["symbol"] == "MSFT" and p["advisor_id"] == "adv_sarah"
    }
    overdue_msft = [
        h
        for h in book["households"]
        if h["advisor_id"] == "adv_sarah"
        and h["household_id"] in msft_hhs
        and h["last_review_date"] < cutoff
    ]
    assert len(overdue_msft) >= 5

    # Anchor flow: Marcus's client is isolated under adv_marcus
    owen = next(
        h for h in book["households"] if h["household_id"] == "hh_marcus_anchor"
    )
    assert owen["advisor_id"] == "adv_marcus"


def test_monthly_positions_reconcile_to_current_accounts_and_trades():
    book = _load_module().generate_advisor_book()
    current = {p["position_id"]: p for p in book["positions"] if "snapshot_of" not in p}
    by_holding = defaultdict(list)
    for p in book["positions"]:
        by_holding[p.get("snapshot_of", p["position_id"])].append(p)

    assert len({p["position_id"] for p in book["positions"]}) == len(book["positions"])
    assert set(current) == set(by_holding)
    for position_id, snapshots in by_holding.items():
        assert len({p["as_of_date"] for p in snapshots}) == 12
        account_ids = {p["account_id"] for p in snapshots}
        assert account_ids == {current[position_id]["account_id"]}
        for p in snapshots:
            assert p["market_value"] == round(p["market_price"] * p["quantity"], 2)
    for account in book["accounts"]:
        value = sum(
            p["market_value"]
            for p in current.values()
            if p["account_id"] == account["account_id"]
        )
        assert round(value + account["cash_balance"], 2) == account["market_value"]

    msft = {p["as_of_date"]: p for p in by_holding["pos_0001"]}
    assert msft["2026-09-30"]["quantity"] == 150
    assert msft["2026-10-31"]["quantity"] == msft["2026-11-30"]["quantity"] == 160
    assert msft["2026-09-30"]["market_price"] != msft["2026-11-30"]["market_price"]


def test_alpaca_fixture_attaches_only_the_executed_order_to_its_owned_account():
    mod = _load_module()
    plain = mod.generate_advisor_book()
    book = mod.generate_advisor_book(with_alpaca_fixture=True)
    assert len(book["transactions"]) == len(plain["transactions"]) + 1
    assert book["transactions"][:-1] == plain["transactions"]
    fill = book["transactions"][-1]
    assert fill["transaction_id"] == "txn_alpaca_fixture_order_1"
    assert fill["advisor_id"] == "adv_sarah"
    assert fill["household_id"] == "hh_priya_nair"
    assert fill["account_id"] == "acct_priya_tfsa"
    assert (fill["symbol"], fill["quantity"], fill["amount"]) == ("AAPL", 5, -951.25)
    assert fill["txn_date"] == "2026-01-02"
    holdings = {
        p["as_of_date"]: p
        for p in book["positions"]
        if p["account_id"] == "acct_priya_tfsa" and p["symbol"] == "AAPL"
    }
    assert holdings["2025-12-31"]["quantity"] == 135
    assert holdings["2026-01-31"]["quantity"] == 140
    with TestCase().assertRaisesRegex(ValueError, "does not belong"):
        mod._sandbox_fills(
            [
                {
                    "account_id": "acct_priya_tfsa",
                    "firm_id": mod.FIRM_ID,
                    "advisor_id": "adv_marcus",
                    "household_id": "hh_marcus_anchor",
                }
            ],
            date(2026, 1, 1),
            date(2026, 11, 30),
        )
