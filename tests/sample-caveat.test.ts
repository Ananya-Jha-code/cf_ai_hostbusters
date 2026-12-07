// The chat's sample caveat (spike B rerun, step 15): a fixed line under an
// answer that names a sample hostname, whatever the model said. Pure.
import { describe, expect, it } from "vitest";
import { sampleCaveat, sampleHostnamesIn } from "../src/ui/sample-caveat";

const SAMPLES = ["dns.google", "github.com", "microsoft.com"];

describe("sampleHostnamesIn", () => {
  it.each([
    ["dns.google is captive.", ["dns.google"]],
    ["The class of dns.google is captive", ["dns.google"]],
    ["`github.com`", ["github.com"]],
    ["(github.com)", ["github.com"]],
    ['"github.com",', ["github.com"]],
    ["**dns.google**: captive", ["dns.google"]],
    [
      "- github.com: drifted\n- dns.google: captive",
      ["dns.google", "github.com"]
    ],
    ["GitHub.com is drifted", ["github.com"]],
    ["at the end: github.com", ["github.com"]],
    ["It is github.com.", ["github.com"]],
    ["github.com's address", ["github.com"]],
    ["dns.google, dns.google and dns.google", ["dns.google"]]
  ])("%j names %j", (text, expected) => {
    expect(sampleHostnamesIn(text, SAMPLES)).toEqual(expected);
  });

  it.each([
    // A longer name that contains a sample name is a different hostname.
    ["www.microsoft.com is healthy"],
    ["api.github.com is fine"],
    ["github.com.evil.example"],
    ["notgithub.com"],
    ["github-com.example"],
    ["dns-google.example"],
    ["github.community"],
    ["dns.googleapis.com"],
    ["xdns.google"],
    ["No hostnames here."],
    [""]
  ])("%j does not name a sample", (text) => {
    expect(sampleHostnamesIn(text, SAMPLES)).toEqual([]);
  });

  it("dots in a hostname are not wildcards", () => {
    expect(sampleHostnamesIn("dnsXgoogle", SAMPLES)).toEqual([]);
  });

  it("no sample rows, no names", () => {
    expect(sampleHostnamesIn("dns.google", [])).toEqual([]);
  });
});

describe("sampleCaveat", () => {
  it("one hostname", () => {
    expect(sampleCaveat(["dns.google"])).toBe(
      "Example data: dns.google is a public site used as an example, not a real customer."
    );
  });

  it("several hostnames", () => {
    expect(sampleCaveat(["dns.google", "github.com"])).toBe(
      "Example data: dns.google and github.com are public sites used as examples, not real customers."
    );
    expect(sampleCaveat(["a.com", "b.com", "c.com"])).toBe(
      "Example data: a.com, b.com and c.com are public sites used as examples, not real customers."
    );
  });

  it("none: no caveat", () => {
    expect(sampleCaveat([])).toBeNull();
  });
});
