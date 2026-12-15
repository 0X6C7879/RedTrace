"""Offline regression checks using synthetic notes, with the same tiktoken as the CLI."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


def notes(prompt, identifier, text='校对', description='正文', extension='red'):
    schema = {'type': 'object', 'properties': {'description': {'type': 'string', 'description': description}},
              'function': {'description': extension}}
    return {'tools': [{'type': 'function', 'function': {'name': 'read_notes', 'parameters': schema}}],
            'messages': [{'role': 'system', 'content': prompt}, {'role': 'user', 'content': text},
                         {'role': 'assistant', 'tool_calls': [{'id': identifier}]},
                         {'role': 'tool', 'tool_call_id': identifier, 'content': '一页'}]}


class PromptComparison(unittest.TestCase):
    def compare(self, old, new, error=None):
        script = Path(__file__).with_name('measure-prompt-requests.py')
        with tempfile.TemporaryDirectory() as directory:
            before, after, output = (Path(directory) / name for name in ('before', 'after', 'result'))
            first = notes('提取标题。', 'first')
            for path, request in [(before, old), (after, new)]:
                path.write_text(json.dumps({str(i): [first, request] for i in range(8)}), encoding='utf-8')
            result = subprocess.run([sys.executable, '-O', script, before, after, output],
                                    capture_output=True, text=True)
            if error:
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('第 2 轮' + error, result.stderr)
                self.assertFalse(output.exists())
            else:
                self.assertEqual(result.returncode, 0, result.stderr)
                row = json.loads(output.read_text(encoding='utf-8'))['roles'][0]
                self.assertEqual(row['description_changed_turns'], [2])
                self.assertEqual(row['requests'], 2)

    def test_only_declared_call_ids_and_schema_prose_can_vary(self):
        old = notes('请仔细检查全文。' * 10, 'fixture-1111111111111')
        new = notes('检查。', 'fixture-2222222222222', description='笔记内容')
        self.compare(old, new)
        new['messages'][-1]['tool_call_id'] = 'fixture-3333333333333'
        self.compare(old, new, '任务或动态消息变化')

    def test_extension_and_real_field_changes_are_contract_changes(self):
        old = notes('校对全文。' * 10, 'note')
        self.compare(old, notes('检查。', 'note', extension='blue'), '工具结构变化')
        new = notes('检查。', 'note')
        del new['tools'][0]['function']['parameters']['properties']['description']
        self.compare(old, new, '工具结构变化')

    def test_message_dates_and_paths_are_user_data(self):
        for old, new in [('/tmp/redtrace-request-A', '/tmp/redtrace-request-B'),
                         ('{"createdAt":"2026-01-01T00:00:00.000Z"}', '{"createdAt":"2026-01-02T00:00:00.000Z"}')]:
            with self.subTest(text=old):
                self.compare(notes('校对全文。' * 10, 'note', old), notes('检查。', 'note', new), '任务或动态消息变化')


if __name__ == '__main__':
    unittest.main()
