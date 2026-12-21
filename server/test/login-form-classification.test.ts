import { describe, it, expect } from "vitest";
import { describePage, selectFields, type PageInfo } from "../src/desktop-browser-observe.ts";

function fixture(...types: string[]) {
  const fields = types.map((type, index) => ({type, ref: `i${index}`, index, autocomplete:"", name:"", id:"", value:"", editable:true, beforePassword:false}));
  const url = "https://example.test/";
  const info: PageInfo = {url, pageUrl:url, host:"example.test",port:"443",frameUrl:url,frameOrdinal:0,inputs:fields};
  const form: NonNullable<PageInfo["selected"]> = {
    ref:"f",hasForm:true,frame:0,origin:url,fields,action:url,method:"post",target:"",nativeSubmitSafe:true,unsafe:false,signature:"private",ready:"complete",account:undefined,
    submitters:[{ref:"b",safe:true,explicitUnsafe:false,disabled:false,action:url,method:"post",target:""}],
  };
  info.forms = [form];
  return {info,form};
}

describe("login field selection", () => {
  it("selects only the requested unmarked code on the same form", () => {
    const {info,form} = fixture("email","password","text");
    expect(selectFields(info,form,{})).toBe("unknown_field");
    expect(selectFields(info,form,{codeField:"i2"})).toBeUndefined();
    expect(info).toMatchObject({usernameIndex:0,passwordIndex:1,otpIndex:2});
    expect(selectFields(info,form,{codeField:"i1"})).toBe("field_changed");
  });
  it("requires an explicit reference even beside a password", () => {
    const {info,form} = fixture("text","password");
    expect(selectFields(info,form,{})).toBe("unknown_field");
    expect(selectFields(info,form,{usernameField:"i0"})).toBeUndefined();
    expect(info).toMatchObject({usernameIndex:0,passwordIndex:1});
  });
  it("rejects ambiguous unmarked fields", () => {
    const {info,form} = fixture("text","text","password");
    expect(selectFields(info,form,{usernameField:"i1"})).toBe("field_changed");
    expect(selectFields(info,form,{codeField:"i1"})).toBe("field_changed");
  });
  it("does not interpret one-time-code as the source of the code", () => {
    const {info,form} = fixture("tel");
    form.fields[0]!.autocomplete = "one-time-code";
    expect(selectFields(info,form,{})).toBeUndefined();
    expect(describePage(info)).not.toMatch(/sms|totp|private/i);
  });
});
