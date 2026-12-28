import { describe, expect, it } from "vitest";
import { detailsMissingFromTitle } from "./task-details.js";

describe("details a task title leaves out", () => {
  it.each([
    ["Notify the custodian of the new address", "Send the new address (40 Quidi Vidi Rd, St. John's, NL A1A 1C1) to Northstar Custody.", ["40 Quidi Vidi Rd"]],
    ["Update mailing address", "Replace the address with 7B King's Bridge Road.", ["7B King's Bridge Road"]],
    ["Update mailing address", "New home is 1200 5th Ave.", ["1200 5th Ave"]],
    ["Update mailing address", "New home is 88 St. Clair Avenue West.", ["88 St. Clair Avenue"]],
    ["Update mailing address", "New home is 5 Churchill Square, previously 310 Deer Lake Pkwy.", ["5 Churchill Square", "310 Deer Lake Pkwy"]],
    // A longer street number is a different address.
    ["Send 140 Quidi Vidi Rd to Northstar Custody", "Send the new address, 40 Quidi Vidi Rd.", ["40 Quidi Vidi Rd"]],
    ["Confirm the replacement address", "Change 9 Gower Street to 40 Quidi Vidi Rd.", ["9 Gower Street", "40 Quidi Vidi Rd"]],
    ["Update contact details", "New phone is (709) 555-0142 and email is lee.home@example.ca.", ["lee.home@example.ca", "(709) 555-0142"]],
  ])("reports contact details missing from %j", (title, summary, lost) => {
    expect(detailsMissingFromTitle({title, summary})).toEqual(lost);
  });

  it.each([
    ["Send 40 Quidi Vidi Road to Northstar Custody", "Send the new address, 40 Quidi Vidi Rd, St. John's, NL A1A 1C1."],
    ["send 40 quidi vidi rd to northstar", "Send the new address, 40 Quidi Vidi Rd."],
    ["Call 709.555.0142 about the transfer", "Call (709) 555-0142."],
    ["Email LEE.HOME@example.ca the form", "Send the form to lee.home@example.ca."],
    ["Confirm review agenda", "A 12 month review in St. John's covering 2 accounts by the way, raised in 2026."],
    ["Confirm review agenda", "Confirm agenda items, including liquidity planning and duration preferences from recent meetings."],
  ])("accepts %j", (title, summary) => {
    expect(detailsMissingFromTitle({title, summary})).toEqual([]);
  });

  it("requires the figures and dates the advisor stated, in any format", () => {
    const request = "Add a task to move $25k into the RRSP, sell 1,250 shares and trim the fund to 5% by December 10.";
    const summary = "Move $25,000 to the RRSP, sell 1,250 shares and trim the fund to 5% by 2026-12-10.";
    expect(detailsMissingFromTitle({title:"Fund the RRSP", summary}, request)).toEqual(["$25,000", "5%", "1,250 shares", "2026-12-10"]);
    expect(detailsMissingFromTitle({title:"Move $2,500, sell 250 shares, trim to 15%", summary, due_date:"2026-10-12"}, request))
      .toEqual(["$25,000", "5%", "1,250 shares", "2026-12-10"]);
    const title = "Move $25,000 to the RRSP, sell 1250 shares and trim the fund to 5%";
    expect(detailsMissingFromTitle({title, summary, due_date:"2026-12-10"}, request)).toEqual([]);
    expect(detailsMissingFromTitle({title:title + " by Dec 10", summary}, request)).toEqual([]);
  });

  it("leaves supporting figures and dates in the summary", () => {
    const request = "Propose a task to discuss the ABC concentration at the next meeting.";
    const summary = "ABC is 31.4% of AUM ($82,000) after the 2026-11-10 check-in.";
    expect(detailsMissingFromTitle({title:"Discuss ABC concentration at the next meeting", summary}, request)).toEqual([]);
    // Without the advisor's message there is no evidence that a figure was requested.
    expect(detailsMissingFromTitle({title:"Discuss ABC concentration", summary})).toEqual([]);
  });
});
