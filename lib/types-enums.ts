// Enum values: the enum type a literal names, and a value as its member's name or number,
// several for flags.

import type { EnumType, Model } from "./model.ts";
import { own } from "./query.ts";
import { invalid, readOnce } from "./types.ts";

// The enum type a literal names, by its namespace or its schema's alias
function enumNamed(model: Model, name: string): EnumType | undefined {
  const dot = name.lastIndexOf(".");
  const namespace = own(model.aliases, name.slice(0, Math.max(dot, 0)));
  return own(
    model.enumTypes,
    namespace ? `${namespace}${name.slice(dot)}` : name,
  );
}

// An enum's value as its member's name, given by name or by number; several, for flags
function enumValue(value: unknown, type: EnumType): string {
  if (!type.isFlags) {
    const text = String(value).trim();
    const member = type.members.find(
      (m) => m.name === text || m.value === text,
    );
    if (!member) throw invalid(value, type.name);
    return member.name;
  }
  // One spelling for one value, as it's compared, grouped and counted as text: the largest
  // members that make it up, so R,W and RW are one where a member stands for both
  const bits = enumNumber(value, type);
  const members = type.members
    .map((m) => ({ name: m.name, bits: BigInt(m.value) }))
    .sort((a, b) => (a.bits < b.bits ? 1 : a.bits > b.bits ? -1 : 0));
  if (bits === 0n) {
    const none = members.find((m) => m.bits === 0n);
    if (!none) throw invalid(value, type.name);
    return none.name;
  }
  let left = bits;
  const used = members.filter((m) => {
    if (!m.bits || (bits & m.bits) !== m.bits || !(left & m.bits)) return false;
    left &= ~m.bits;
    return true;
  });
  if (left) throw invalid(value, type.name);
  return used
    .reverse()
    .map((m) => m.name)
    .join(",");
}

// An enum's value as a number, which is what orders and compares it: a member, several for a
// flags type, or the number itself. A bigint: flags go up to 64 bits, past what | keeps of a
// number, and past a double's digits.
function enumNumber(value: unknown, type: EnumType): bigint {
  return readOnce(type, String(value), (text) => readEnumNumber(text, type));
}

function readEnumNumber(value: string, type: EnumType): bigint {
  return value.split(",").reduce((all, part) => {
    const text = part.trim();
    const member = type.members.find((m) => m.name === text);
    // Twenty digits hold any 64 bits. More would be read again for every row.
    if (!member && !/^-?\d{1,20}$/.test(text)) throw invalid(value, type.name);
    const n = BigInt(member ? member.value : text);
    return type.isFlags ? all | n : n;
  }, 0n);
}

export { enumNamed, enumNumber, enumValue };
