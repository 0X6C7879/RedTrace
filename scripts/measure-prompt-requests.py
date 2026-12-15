"""离线比较 role-request-metrics.fixture.mjs 的完整输入；需独立安装 tiktoken。"""
import json
import re
import sys
from collections import Counter
from pathlib import Path

import tiktoken

before_path, after_path, output_path = map(Path, sys.argv[1:])
encoder = tiktoken.get_encoding('o200k_base')


def serialize(value, *, sort_keys=False):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=sort_keys)


def identical(left, right):
    # 字典的直接比较会把 true 与 1 视为相同。
    return serialize(left, sort_keys=True) == serialize(right, sort_keys=True)


def dynamic_context(request, ids):
    # 仅对协议中的本地调用 ID 建立跨轮次别名。正文原样比较，计数始终用原始请求。
    def normalize_call(call):
        key = call.get('id')
        if isinstance(key, str) and re.fullmatch(r'fixture-[0-9]{13}', key):
            return {**call, 'id': ids.setdefault(key, len(ids))}
        return call

    messages = []
    for message in request['messages']:
        item = message.copy()
        if item['role'] == 'system':
            item['content'] = None
        elif item['role'] == 'assistant' and item.get('tool_calls'):
            item['tool_calls'] = [normalize_call(call) for call in item['tool_calls']]
        elif item['role'] == 'tool' and 'tool_call_id' in item:
            key = item['tool_call_id']
            item['tool_call_id'] = ids.get(key, key)
        messages.append(item)
    return messages


def schema_contract(value):
    """只沿 Schema 的子定义递归，保留属性名、扩展、枚举、默认值和示例。"""
    if isinstance(value, list):
        return [schema_contract(item) for item in value]
    if not isinstance(value, dict):
        return value

    result = value.copy()
    if isinstance(value.get('description'), str):
        del result['description']
    for key, item in value.items():
        if key in ('properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'):
            result[key] = {name: schema_contract(schema) for name, schema in item.items()}
        elif key in ('items', 'prefixItems', 'additionalItems', 'contains', 'additionalProperties',
                     'propertyNames', 'unevaluatedItems', 'unevaluatedProperties', 'allOf', 'anyOf',
                     'oneOf', 'not', 'if', 'then', 'else', 'contentSchema'):
            result[key] = schema_contract(item)
    return result


def tool_contract(tool):
    # 包装字段仅在工具层生效。Schema 内的同名扩展必须逐字保留。
    wrapped = tool.get('type') == 'function' and 'function' in tool
    definition = (tool['function'] if wrapped else tool).copy()
    if not isinstance(definition.get('name'), str):
        return tool
    if isinstance(definition.get('description'), str):
        del definition['description']
    key = 'input_schema' if not wrapped and 'input_schema' in definition else 'parameters'
    if key in definition:
        definition[key] = schema_contract(definition[key])
    return {**tool, 'function': definition} if wrapped else definition


def counts(request):
    count = lambda value: len(encoder.encode_ordinary(serialize(value)))
    return {
        'system': count([m for m in request['messages'] if m['role'] == 'system']),
        'tools': count(request['tools']),
        'dynamic': count([m for m in request['messages'] if m['role'] != 'system']),
        'total': count({'messages': request['messages'], 'tools': request['tools']}),
    }


before, after = (json.loads(p.read_text()) for p in (before_path, after_path))
if before.keys() != after.keys() or len(before) != 8:
    raise ValueError('离线样本需要前后相同的 8 个场景')
rows = []
for role, previous in before.items():
    current = after[role]
    if not previous or len(previous) != len(current):
        raise ValueError(f'{role} 的请求缺失或轮数不符')
    old_count, new_count = Counter(), Counter()
    old_ids, new_ids = {}, {}
    description_turns = []
    for turn, (old, new) in enumerate(zip(previous, current), 1):
        if not identical(old['tools'], new['tools']):
            if not identical([tool_contract(t) for t in old['tools']], [tool_contract(t) for t in new['tools']]):
                raise ValueError(f'{role} 第 {turn} 轮工具结构变化')
            description_turns.append(turn)
        if not identical(dynamic_context(old, old_ids), dynamic_context(new, new_ids)):
            raise ValueError(f'{role} 第 {turn} 轮任务或动态消息变化')
        old_count.update(counts(old))
        new_count.update(counts(new))
    rows.append({'role': role, 'requests': len(previous), 'before': old_count, 'after': new_count,
                 'saved_percent': round(100 * (1 - new_count['total'] / old_count['total']), 2),
                 'description_changed_turns': description_turns,
                 'schema_identical_except_descriptions': True, 'non_system_messages_equal_except_fixture_ids': True})
result = {'tokenizer': 'tiktoken ' + tiktoken.__version__ + ' / o200k_base',
          'measure': 'total 按各轮原始 messages+tools 的紧凑 JSON 独立编码后求和。分项不可相加，结果不代表服务商账单',
          'normalization': '仅在比较时映射 assistant.tool_calls[].id 与 tool.tool_call_id 的本地 fixture ID，排除系统正文。计量保留原值', 'roles': rows}
output_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
print(result['tokenizer'])
for row in rows:
    print(row['role'], row['before']['total'], '->', row['after']['total'], str(row['saved_percent']) + '%')
not_reduced = [row['role'] for row in rows if row['after']['total'] >= row['before']['total']]
if not_reduced:
    raise SystemExit('、'.join(not_reduced) + ' 的总 Token 未减少')
