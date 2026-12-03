from pathlib import Path
import tempfile
from unittest.mock import patch
import unittest
from realai_private.alert_history import AlertHistory


class AlertHistoryTests(unittest.TestCase):
    def test_filters_and_uses_the_full_matching_total_for_page_jump(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AlertHistory(Path(directory) / "alerts.sqlite3")
            alert = {"summary": "资源过载", "description": "超出采集阈值", "severity": "警告"}
            for index in range(26):
                store.record(f"device-{index}", f"节点-{index}", [alert])
            store.record("device-0", "节点-0", [])
            store.record("engine", "引擎", [{**alert, "severity": "严重"}])
            first = store.page(12, 1, "节点", "active", "警告")
            third = store.page(12, 3, "节点", "active", "警告")
            self.assertEqual(first["total"], 25)
            self.assertEqual(len(first["events"]), 12)
            self.assertEqual([event["name"] for event in third["events"]], ["节点-1"])
            self.assertEqual(store.page(12, 1, "节点", "resolved", "警告")["total"], 1)

    def test_window_and_source_filter_apply_to_total_and_events(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AlertHistory(Path(directory) / 'alerts.sqlite3')
            alert = {'summary': '采集异常', 'description': '连接失败', 'severity': '警告'}
            now = 8 * 86400
            with patch('realai_private.alert_history.time.time', return_value=2 * 86400):
                store.record('older', '历史节点', [alert])
            with patch('realai_private.alert_history.time.time', return_value=now):
                store.record('current', '当前节点', [alert])
                store.record('excluded', '其他节点', [alert])
            self.assertEqual(store.page(12, 1, '', '', '', now - 3600, ('older', 'current'))['total'], 1)
            history = store.page(12, 1, '', '', '', now - 7 * 86400, ('older', 'current'))
            self.assertEqual(history['total'], 2)
            self.assertEqual([event['source_id'] for event in history['events']], ['current', 'older'])
            bounded = store.page(12, 1, '', '', '', 86400, ('older', 'current'), 2 * 86400)
            self.assertEqual(bounded['total'], 1)
            self.assertEqual(bounded['events'][0]['source_id'], 'older')

    def test_repeated_alert_deduplicates_recovers_and_reopens_persistently(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'alerts.sqlite3'
            store = AlertHistory(path)
            alert = {'summary': '排队超过阈值', 'description': '当前二十五次，阈值二十次', 'severity': '警告'}
            store.record('engine', 'Qwen', [alert])
            store.record('engine', 'Qwen', [{**alert, 'description': '当前三十次'}])
            rows = AlertHistory(path).listing()
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]['description'], '当前三十次')
            self.assertIsNone(rows[0]['resolved_at'])
            store.record('engine', 'Qwen', [])
            self.assertIsNotNone(store.listing()[0]['resolved_at'])
            store.record('engine', 'Qwen', [alert])
            self.assertEqual(len(store.listing()), 2)
            self.assertIsNone(store.listing()[0]['resolved_at'])
