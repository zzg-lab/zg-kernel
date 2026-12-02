#!/usr/bin/env python3
"""将 collect-webgl.cjs 采集的 JSON 转为 components/ungoogled/webgl_config_data.h 格式的 C++ 表项。

用法:
  python3 tools/webgl-json-to-cpp.py <json文件> <前缀，如 kMac2> <配置序号，如 2>
"""
import json
import sys


def fmt_hex(v: int) -> str:
    return f"0x{v:04X}"


def fmt_f32(v: float) -> str:
    s = f"{float(v):.1f}" if float(v).is_integer() else repr(float(v))
    return s + "f"


def emit_param_set(prefix: str, ctx_name: str, data: dict, index: int) -> str:
    renderer = next((x["value"] for x in data["str"] if x["name"] == "UNMASKED_RENDERER_WEBGL"), "")
    lines = [f"// ---- macOS config #{index} {ctx_name} ({renderer}) ----"]

    def check_not_none(items, kind):
        for item in items:
            if item["value"] is None:
                raise ValueError(f"Null value for {ctx_name}.{kind}.{item['name']} ({item['hex']})")

    check_not_none(data["i32"], "i32")
    lines.append(f"inline constexpr WebGLI32Param {prefix}_{ctx_name}_i32[] = {{")
    for x in data["i32"]:
        lines.append(f"    {{{fmt_hex(x['pname'])}, {int(x['value'])}}},  // {x['name']}")
    lines.append("};")

    check_not_none(data["u32"], "u32")
    lines.append(f"inline constexpr WebGLU32Param {prefix}_{ctx_name}_u32[] = {{")
    for x in data["u32"]:
        lines.append(f"    {{{fmt_hex(x['pname'])}, {int(x['value'])}u}},  // {x['name']}")
    lines.append("};")

    if data.get("i64"):
        check_not_none(data["i64"], "i64")
        lines.append(f"inline constexpr WebGLI64Param {prefix}_{ctx_name}_i64[] = {{")
        for x in data["i64"]:
            lines.append(f"    {{{fmt_hex(x['pname'])}, INT64_C({int(x['value'])})}},  // {x['name']}")
        lines.append("};")

    check_not_none(data["f32"], "f32")
    lines.append(f"inline constexpr WebGLF32Param {prefix}_{ctx_name}_f32[] = {{")
    for x in data["f32"]:
        lines.append(f"    {{{fmt_hex(x['pname'])}, {fmt_f32(x['value'])}}},  // {x['name']}")
    lines.append("};")

    check_not_none(data["farray"], "farray")
    lines.append(f"inline constexpr WebGLVec2Param {prefix}_{ctx_name}_farray[] = {{")
    for x in data["farray"]:
        lines.append(f"    {{{fmt_hex(x['pname'])}, {int(x['value'][0])}, {int(x['value'][1])}}},  // {x['name']}")
    lines.append("};")

    check_not_none(data["iarray"], "iarray")
    lines.append(f"inline constexpr WebGLVec2Param {prefix}_{ctx_name}_iarray[] = {{")
    for x in data["iarray"]:
        lines.append(f"    {{{fmt_hex(x['pname'])}, {int(x['value'][0])}, {int(x['value'][1])}}},  // {x['name']}")
    lines.append("};")

    check_not_none(data["str"], "str")
    lines.append(f"inline constexpr WebGLStrParam {prefix}_{ctx_name}_str[] = {{")
    for x in data["str"]:
        val = json.dumps(x["value"])
        lines.append(f"    {{{fmt_hex(x['pname'])}, {val}}},  // {x['name']}")
    lines.append("};")

    lines.append(f"inline constexpr WebGLPrecParam {prefix}_{ctx_name}_prec[] = {{")
    for x in data["prec"]:
        if x["range_min"] is None:
            raise ValueError(f"Null prec for {ctx_name}.{x['name']}")
        lines.append(
            f"    {{{fmt_hex(x['shader_type'])}, {fmt_hex(x['precision_type'])}, "
            f"{int(x['range_min'])}, {int(x['range_max'])}, {int(x['precision'])}}},  // {x['name']}"
        )
    lines.append("};")
    return "\n".join(lines)


def main():
    if len(sys.argv) != 4:
        sys.stderr.write("Usage: webgl-json-to-cpp.py <json> <prefix> <index>\n")
        sys.exit(2)
    json_path, prefix, idx = sys.argv[1], sys.argv[2], int(sys.argv[3])
    data = json.load(open(json_path, encoding="utf-8"))
    print(emit_param_set(prefix, "gl1", data["gl1"], idx))
    print()
    print(emit_param_set(prefix, "gl2", data["gl2"], idx))


if __name__ == "__main__":
    main()
