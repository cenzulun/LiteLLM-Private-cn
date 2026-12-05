import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
import tempfile

import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from litellm import Router
from litellm.proxy.auth.user_api_key_auth import user_api_key_auth
from litellm.types.proxy.auth.user_roles import LitellmUserRoles
from realai_private.monitor_config import configuration_repository
from realai_private.route_config import CONFIG_KEY, RouteSettings, RouteSynchronizer, parse_document, route_configuration_router
from realai_private.route_canvas import RouteCanvas


class Repository:
    value = None
    def __init__(self):
        self.other = {}

    async def get_param(self, key):
        value = self.value if key == CONFIG_KEY else self.other.get(key)
        return SimpleNamespace(param_value=value) if value else None
    async def set_param_if_revision(self, key, value, revision):
        current = await self.get_param(key)
        if (current.param_value if current else {}).get("revision", 0) != revision:
            return False
        if key == CONFIG_KEY:
            self.value = value
        else:
            self.other[key] = value
        return True


class RouteConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.repository = Repository()
        self.role = LitellmUserRoles.PROXY_ADMIN
        self.router = Router(model_list=[{"model_name":"Qwen-Test", "litellm_params":{"model":"openai/Qwen-Test", "api_base":"http://127.0.0.1:9999/v1", "api_key":"local-only", "mock_response":"line-selected"}}], routing_strategy="latency-based-routing")
        self.app = FastAPI()
        self.app.include_router(route_configuration_router())
        self.app.dependency_overrides[user_api_key_auth] = lambda: SimpleNamespace(user_role=self.role, user_id="local-admin")
        self.app.dependency_overrides[configuration_repository] = lambda: self.repository
        self.client = TestClient(self.app)
        self.patch = patch("realai_private.route_config.runtime_settings", return_value=self.router)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def payload(self, revision=0, **updates):
        settings = RouteSettings(**updates).model_dump()
        return {"revision":revision,"yaml_text":yaml.safe_dump({"router_settings":settings})}

    def test_preview_does_not_save_and_rejects_secret_fields_or_cycles(self):
        self.assertEqual(self.client.post("/private/routing/preview",json=self.payload()).status_code,200)
        self.assertIsNone(self.repository.value)
        for text in ["router_settings: [", "router_settings:\n  redis_password: secret", "router_settings:\n  timeout: 1\n  timeout: 2", "router_settings:\n  timeout: 0", "router_settings:\n  timeout: true", "router_settings:\n  fallbacks:\n    - A: [B]\n    - B: [A]"]:
            self.assertEqual(self.client.post("/private/routing/preview",json={"revision":0,"yaml_text":text}).status_code,422)

    def test_publish_persists_and_applies_without_replacing_router_and_conflicts(self):
        identity = id(self.router)
        result = self.client.put("/private/routing/configuration",json=self.payload(num_retries=4,timeout=121,routing_strategy="least-busy"))
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(self.repository.value["settings"]["timeout"],121)
        self.assertEqual(id(self.router),identity)
        self.assertEqual(self.router.settings().as_dict()["timeout"],121)
        self.assertEqual(self.router.settings().routing_strategy,"least-busy")
        self.assertEqual(self.client.put("/private/routing/configuration",json=self.payload()).status_code,409)
        self.assertEqual(len(self.router.registry().deployments()),1)

    def test_rollback_creates_new_revision(self):
        self.client.put("/private/routing/configuration",json=self.payload(timeout=111))
        result=self.client.post("/private/routing/rollback",json=self.payload(revision=1))
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(self.repository.value["revision"],2)
        self.assertEqual(self.router.settings().as_dict()["timeout"],180)

    def test_draft_is_saved_without_publication_and_rollback_is_specific_to_line(self):
        first = {"id": "team-a", "name": "业务甲", "canvas": {"nodes": [
            {"id": "qwen", "model": "Qwen-Test", "x": 440, "y": 40, "timeout_seconds": 42}], "edges": []}}
        second = {**first, "id": "team-b", "name": "业务乙"}
        draft = {**first, "canvas": {**first["canvas"], "nodes": [
            {**first["canvas"]["nodes"][0], "timeout_seconds": 67}]}}
        self.assertEqual(self.client.put("/private/routing/drafts/team-a", json=draft).status_code, 200)
        self.assertIsNone(self.repository.value)
        self.assertEqual(self.client.get("/private/routing/drafts").json()["lines"][0]["canvas"]["nodes"][0]["timeout_seconds"], 67)
        self.assertEqual(self.client.get("/private/routing/lines").json()["lines"], [])
        for revision, lines in enumerate(([first, second], [draft, second], [draft, {**second, "name": "业务乙新版"}])):
            result = self.client.put("/private/routing/configuration", json={**self.payload(revision), "lines": lines})
            self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.client.post("/private/routing/line-rollback", json={"revision": 2, "line_id": "team-a"}).status_code, 409)
        response = self.client.post("/private/routing/line-rollback", json={"revision": 3, "line_id": "team-a"})
        self.assertEqual(response.status_code, 200, response.text)
        current = self.repository.value["lines"]
        self.assertEqual(current[0]["canvas"]["nodes"][0]["timeout_seconds"], 42)
        self.assertEqual(current[1]["name"], "业务乙新版")

    def test_published_line_rename_is_atomic_and_can_be_rolled_back(self):
        old_id = "Qwen3.5-Old"
        new_id = "Qwen3.5-New"
        original = {"id": old_id, "name": "业务线路", "session_affinity": True, "canvas": {"nodes": [
            {"id": "qwen", "model": "Qwen-Test", "x": 440, "y": 40}], "edges": []}}
        draft = {**original, "id": new_id}
        self.assertEqual(self.client.put("/private/routing/configuration", json={
            **self.payload(), "lines": [original]}).status_code, 200)
        self.assertEqual(self.client.put(f"/private/routing/drafts/{old_id}", json=draft).status_code, 200)
        self.assertEqual(self.client.get("/private/routing/drafts").json()["renamed_from"], {new_id: old_id})
        self.assertIsNotNone(self.router.registry().routing_group(old_id))
        self.assertIsNone(self.router.registry().routing_group(new_id))
        publication = {**self.payload(revision=1), "lines": [draft],
                       "rename": {"original": old_id, "replacement": new_id}}
        self.assertEqual(self.client.post("/private/routing/preview", json=publication).status_code, 200)
        self.assertEqual(self.client.put("/private/routing/configuration", json=publication).status_code, 200)
        self.assertIsNone(self.router.registry().routing_group(old_id))
        self.assertIsNotNone(self.router.registry().routing_group(new_id))
        self.assertEqual(self.client.get("/private/routing/drafts").json()["lines"], [])
        self.assertTrue(self.repository.value["lines"][0]["session_affinity"])
        self.assertEqual(self.client.post("/private/routing/line-rollback", json={
            "revision": 2, "line_id": new_id}).status_code, 200)
        self.assertIsNotNone(self.router.registry().routing_group(old_id))
        self.assertIsNone(self.router.registry().routing_group(new_id))

    def test_global_call_name_is_published_and_restored_with_canvas(self):
        canvas = {"nodes": [{"id": "qwen", "model": "Qwen-Test", "x": 450, "y": 80}], "edges": []}
        first = self.client.put("/private/routing/configuration", json={**self.payload(), "canvas": canvas})
        self.assertEqual(first.status_code, 200, first.text)
        name = "Qwen.Global-v2"
        candidate = {**self.payload(revision=1, global_route_name=name), "canvas": canvas}
        preview = self.client.post("/private/routing/preview", json=candidate)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertIsNone(self.router.registry().routing_group(name))
        collision = self.client.post("/private/routing/preview", json={
            **self.payload(revision=1, global_route_name="Qwen-Test"), "canvas": canvas})
        self.assertEqual(collision.status_code, 422, collision.text)
        published = self.client.put("/private/routing/configuration", json=candidate)
        self.assertEqual(published.status_code, 200, published.text)
        self.assertFalse(published.json()["sync_error"])
        self.assertEqual(self.client.get("/private/routing/configuration").json()["global_route_id"], name)
        self.assertEqual(self.client.get("/private/routing/lines").json()["lines"][0]["id"], name)
        self.assertIsNone(self.router.registry().routing_group("global-model-route"))
        self.assertEqual(self.router.registry().routing_group(name).models, [f"{name}__qwen"])
        answer = asyncio.run(self.router.acompletion(model=name, messages=[{"role": "user", "content": "test"}]))
        self.assertEqual(answer.choices[0].message.content, "line-selected")
        restored = self.client.post("/private/routing/line-rollback", json={"revision": 2})
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertIsNone(self.router.registry().routing_group(name))
        self.assertIsNotNone(self.router.registry().routing_group("global-model-route"))

    def test_canvas_saved_and_restored_with_revision(self):
        payload = self.payload()
        payload["canvas"] = {"nodes": [{"id": "qwen", "model": "Qwen-Test", "x": 450, "y": 80}], "edges": []}
        result = self.client.put("/private/routing/configuration", json=payload)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(
            self.repository.value["canvas"], RouteCanvas.model_validate(payload["canvas"]).model_dump(exclude_none=True)
        )
        second = self.payload(revision=1, timeout=120)
        self.assertEqual(self.client.put("/private/routing/configuration", json=second).status_code, 200)
        result = self.client.post("/private/routing/rollback", json=self.payload(revision=2))
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(
            self.repository.value["canvas"], RouteCanvas.model_validate(payload["canvas"]).model_dump(exclude_none=True)
        )

    def test_canvas_rejects_unknown_model_even_without_fallbacks(self):
        payload = self.payload()
        payload["canvas"] = {"nodes": [{"id": "unknown", "model": "unknown", "x": 0, "y": 0}], "edges": []}
        self.assertEqual(self.client.post("/private/routing/preview", json=payload).status_code, 422)
        self.assertIsNone(self.repository.value)

    def test_catalog_lists_each_published_line_as_one_entry(self):
        self.repository.value = {
            "canvas": {"nodes": [
                {"id": "model-1", "model": "Qwen-Test", "x": 440, "y": 40},
                {"id": "model-2", "model": "Qwen-Test", "x": 440, "y": 330},
                {"id": "backup", "model": "GLM-Backup", "x": 760, "y": 40, "mode": "backup"},
                {"id": "detached", "model": "Kimi-Unused", "x": 760, "y": 330, "mode": "detached"},
            ], "edges": [{"source": "model-1", "target": "backup"}]},
            "lines": [{
                "id": "custom-line", "name": "业务线路",
                "canvas": {"nodes": [{"id": "qwen", "model": "Qwen-Test", "x": 440, "y": 40}], "edges": []},
            }],
        }
        listed = self.client.get("/private/routing/lines")
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.json()["lines"], [
            {"id": "global-model-route", "name": "全局模型路由"},
            {"id": "custom-line", "name": "业务线路"},
        ])

    def test_published_routing_line_is_hot_applied_and_callable(self):
        payload = self.payload()
        payload["lines"] = [{
            "id": "qwen-balanced",
            "name": "Qwen 均衡线路",
            "routing_strategy": "least-busy",
            "canvas": {"nodes": [{"id": "qwen", "model": "Qwen-Test", "x": 440, "y": 40}], "edges": []},
        }]
        response = self.client.put("/private/routing/configuration", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.repository.value["lines"][0]["id"], payload["lines"][0]["id"])
        self.assertEqual(self.repository.value["lines"][0]["name"], payload["lines"][0]["name"])
        self.assertEqual(self.router.settings().as_dict()["routing_groups"], [{
            "group_name": "qwen-balanced", "models": ["qwen-balanced__qwen"], "routing_strategy": "least-busy",
            "routing_strategy_args": None,
        }])
        self.assertIsNotNone(self.router.registry().routing_group("qwen-balanced"))
        result = asyncio.run(self.router.acompletion(model="qwen-balanced", messages=[{"role": "user", "content": "test"}]))
        self.assertEqual(result.choices[0].message.content, "line-selected")
        listed = self.client.get("/private/routing/lines")
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.json()["lines"], [{"id": "qwen-balanced", "name": "Qwen 均衡线路"}])

    def test_existing_line_can_be_edited_and_published_again(self):
        payload = self.payload()
        payload['lines'] = [{'id': 'repeat-line', 'name': '可修改线路', 'routing_strategy': 'least-busy',
                             'canvas': {'nodes': [{'id': 'primary', 'model': 'Qwen-Test', 'x': 440, 'y': 40}], 'edges': []}}]
        first = self.client.put('/private/routing/configuration', json=payload)
        self.assertEqual(first.status_code, 200, first.text)
        payload['revision'] = 1
        payload['lines'][0]['routing_strategy'] = 'priority'
        payload['lines'][0]['canvas']['nodes'][0]['timeout_seconds'] = 77
        second = self.client.put('/private/routing/configuration', json=payload)
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(self.router.registry().routing_group('repeat-line').routing_strategy, 'priority')
        clone = next(row for row in self.router.registry().deployments() if row['model_name'] == 'repeat-line__primary')
        self.assertEqual(clone['litellm_params']['timeout'], 77)
        self.assertEqual(len({row['model_info']['id'] for row in self.router.registry().deployments()}), 2)

    def test_fourteen_model_line_can_be_validated_and_published(self):
        from litellm.router_api import ChangeSet
        from litellm.types.router import Deployment
        models = [f'Qwen-Pool-{index}' for index in range(14)]
        self.router.apply(ChangeSet(upsert=[Deployment.model_validate({
            'model_name': model, 'litellm_params': {'model': 'openai/' + model, 'api_key': 'test-only', 'mock_response': 'large-line'},
        }) for model in models]))
        payload = self.payload()
        payload['lines'] = [{'id': 'fourteen-line', 'name': '十四模型线路', 'routing_strategy': 'priority', 'canvas': {
            'nodes': [{'id': f'n{index}', 'model': model, 'x': 480 + index % 3 * 320, 'y': 40 + index // 3 * 320} for index, model in enumerate(models)], 'edges': [],
        }}]
        settings = RouteSettings().model_dump()
        settings['fallbacks'] = [{'fourteen-line': [f'fourteen-line__n{index}' for index in range(14)]}]
        payload['yaml_text'] = yaml.safe_dump({'router_settings': settings})
        response = self.client.put('/private/routing/configuration', json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(self.router.registry().routing_group('fourteen-line').models), 14)

    def test_advanced_document_round_trip_preserves_and_updates_lines(self):
        document = {'router_settings': RouteSettings().model_dump(), 'routing_lines': [
            {'id': 'document-line', 'name': '配置文件线路', 'routing_strategy': 'least-busy',
             'canvas': {'nodes': [{'id': 'primary', 'model': 'Qwen-Test', 'x': 440, 'y': 40}], 'edges': []}}]}
        result = self.client.put('/private/routing/configuration', json={'revision': 0, 'yaml_text': yaml.safe_dump(document)})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(len(self.repository.value['lines']), 1)
        document['routing_lines'][0]['name'] = '修改后的线路'
        result = self.client.put('/private/routing/configuration', json={'revision': 1, 'yaml_text': yaml.safe_dump(document)})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.repository.value['lines'][0]['name'], '修改后的线路')
        self.assertIsNotNone(self.router.registry().routing_group('document-line'))

    def test_distinct_routes_can_share_a_source_model_and_call_independently(self):
        payload = self.payload()
        payload["lines"] = [
            {"id": "line-a", "name": "线路 A", "routing_strategy": "least-busy", "canvas": {"nodes": [{"id": "a", "model": "Qwen-Test", "x": 440, "y": 40}], "edges": []}},
            {"id": "line-b", "name": "线路 B", "routing_strategy": "simple-shuffle", "canvas": {"nodes": [{"id": "b", "model": "Qwen-Test", "x": 440, "y": 40}], "edges": []}},
        ]
        result = self.client.put("/private/routing/configuration", json=payload)
        self.assertEqual(result.status_code, 200, result.text)
        for route in ("line-a", "line-b"):
            response = asyncio.run(self.router.acompletion(model=route, messages=[{"role": "user", "content": "test"}]))
            self.assertEqual(response.choices[0].message.content, "line-selected")

    def test_line_node_mode_and_parameters_reach_runtime_deployments(self):
        from realai_private.route_config import RoutingLine, line_deployments, line_settings

        line = RoutingLine.model_validate({
            "id": "qwen-node-policy",
            "name": "Qwen 节点策略",
            "routing_strategy": "priority",
            "canvas": {
                "nodes": [
                    {"id": "primary", "model": "Qwen-Test", "x": 440, "y": 40,
                     "priority": 2, "timeout_seconds": 90, "max_parallel_requests": 16},
                    {"id": "backup", "model": "GLM-Test", "x": 760, "y": 40, "mode": "backup",
                     "timeout_seconds": 120},
                ],
                "edges": [{"source": "primary", "target": "backup", "kind": "fallback"}],
            },
        })
        settings = line_settings(RouteSettings(), [line])
        group = settings["routing_groups"][0]
        self.assertEqual(group["models"], ["qwen-node-policy__primary"])
        self.assertEqual(group["model_priorities"], {"qwen-node-policy__primary": 2})
        source_router = Router(model_list=[
            {"model_name": "Qwen-Test", "litellm_params": {"model": "openai/qwen", "api_key": "test-only", "mock_response": "primary-result"}},
            {"model_name": "GLM-Test", "litellm_params": {"model": "openai/glm", "api_key": "test-only", "mock_response": "backup-result"}},
        ], routing_strategy="latency-based-routing")
        deployments = line_deployments(source_router, [line])
        self.assertEqual({item["model_name"] for item in deployments}, {
            "qwen-node-policy__primary", "qwen-node-policy__backup",
        })
        by_name = {item["model_name"]: item["litellm_params"] for item in deployments}
        self.assertEqual(by_name["qwen-node-policy__primary"]["timeout"], 90)
        self.assertEqual(by_name["qwen-node-policy__primary"]["max_parallel_requests"], 16)
        self.assertEqual(by_name["qwen-node-policy__backup"]["timeout"], 120)
        from litellm.router_api import ChangeSet
        source_router.apply(ChangeSet(settings=settings, upsert=deployments))
        response = asyncio.run(source_router.acompletion(
            model="qwen-node-policy", messages=[{"role": "user", "content": "test"}]
        ))
        self.assertEqual(response.choices[0].message.content, "primary-result")
        with self.assertRaises(ValueError):
            RoutingLine.model_validate({
                "id": "invalid-backup",
                "name": "未连接备用节点",
                "canvas": {"nodes": [
                    {"id": "primary", "model": "Qwen-Test", "x": 0, "y": 0},
                    {"id": "backup", "model": "GLM-Test", "x": 400, "y": 0, "mode": "backup"},
                ], "edges": []},
            })

    def test_line_canvas_fallback_calls_the_configured_backup_model(self):
        active = Router(model_list=[
            {"model_name": "Qwen-Test", "litellm_params": {"model": "openai/qwen", "api_key": "test-only", "mock_response": "primary"}},
            {"model_name": "GLM-Test", "litellm_params": {"model": "openai/glm", "api_key": "test-only", "mock_response": "fallback-result"}},
        ], routing_strategy="latency-based-routing", num_retries=0)
        settings = RouteSettings(num_retries=0, fallbacks=[
            {"fast-line": ["fast-line__qwen"]},
            {"fast-line__qwen": ["fast-line__glm"]},
        ]).model_dump()
        payload = {"revision": 0, "yaml_text": yaml.safe_dump({"router_settings": settings}), "lines": [{
            "id": "fast-line", "name": "Fast line", "routing_strategy": "least-busy",
            "canvas": {"nodes": [
                {"id": "qwen", "model": "Qwen-Test", "x": 440, "y": 40},
                {"id": "glm", "model": "GLM-Test", "x": 760, "y": 40},
            ], "edges": [{"source": "qwen", "target": "glm", "kind": "fallback"}]},
        }]}
        from realai_private.route_config import (
            RoutingLine, check_lines, line_settings, validate_line_mappings, validate_runtime,
        )
        parsed_line = RoutingLine.model_validate(payload["lines"][0])
        parsed_settings = RouteSettings.model_validate(settings)
        with patch("realai_private.route_config.runtime_settings", return_value=active):
            check_lines([parsed_line])
            validate_line_mappings(parsed_settings, [parsed_line])
            validate_runtime(parsed_settings, [parsed_line])
            result = self.client.put("/private/routing/configuration", json=payload)
            self.assertEqual(result.status_code, 200, result.text)
            response = asyncio.run(active.acompletion(model="fast-line__qwen", messages=[{"role": "user", "content": "test"}], mock_testing_fallbacks=True))
        self.assertEqual(response.choices[0].message.content, "fallback-result")

    def test_line_call_recovers_from_primary_provider_failure(self):
        from realai_private.route_config import RoutingLine, line_deployments, line_settings
        from litellm.router_api import ChangeSet

        active = Router(model_list=[
            {"model_name": "Qwen-Test", "litellm_params": {"model": "openai/qwen", "api_key": "test-only", "mock_response": "litellm.InternalServerError"}},
            {"model_name": "GLM-Test", "litellm_params": {"model": "openai/glm", "api_key": "test-only", "mock_response": "provider-failure-recovered"}},
        ], routing_strategy="least-busy", num_retries=0)
        line = RoutingLine.model_validate({
            "id": "provider-fallback-line", "name": "模型失败切换", "routing_strategy": "least-busy",
            "canvas": {"nodes": [
                {"id": "primary", "model": "Qwen-Test", "x": 440, "y": 40},
                {"id": "backup", "model": "GLM-Test", "mode": "backup", "x": 760, "y": 40},
            ], "edges": [{"source": "primary", "target": "backup", "kind": "fallback"}]},
        })
        settings = line_settings(RouteSettings(num_retries=0, retry_after=0), [line])
        active.apply(ChangeSet(settings=settings, upsert=line_deployments(active, [line])))
        response = asyncio.run(active.acompletion(
            model=line.id, messages=[{"role": "user", "content": "test"}]
        ))
        self.assertEqual(response.choices[0].message.content, "provider-failure-recovered")

    def test_moved_entry_and_balance_survive_save_read_and_rollback(self):
        payload = self.payload()
        payload['canvas'] = {'nodes': [{'id': 'qwen', 'model': 'Qwen-Test', 'x': 600, 'y': 200}],
                             'edges': [], 'layout': {'entry': {'x': 30, 'y': 300}, 'balance': {'x': 300, 'y': 400}}}
        self.assertEqual(self.client.put('/private/routing/configuration', json=payload).status_code, 200)
        saved = self.client.get('/private/routing/configuration').json()
        self.assertEqual(saved['canvas'], RouteCanvas.model_validate(payload['canvas']).model_dump(exclude_none=True))
        self.assertEqual(self.client.put('/private/routing/configuration', json=self.payload(revision=1)).status_code, 200)
        self.assertEqual(self.client.post('/private/routing/rollback', json=self.payload(revision=2)).status_code, 200)
        self.assertEqual(
            self.repository.value['canvas'], RouteCanvas.model_validate(payload['canvas']).model_dump(exclude_none=True)
        )

    def test_backup_of_nonfirst_balanced_node_is_reachable(self):
        import litellm
        from prometheus_client import CollectorRegistry
        from realai_private.routing_telemetry import RoutingTelemetry, EventJournal
        from realai_private.route_config import RoutingLine, line_deployments, line_settings
        from litellm.router_api import ChangeSet
        folder = tempfile.TemporaryDirectory()
        observer = RoutingTelemetry(CollectorRegistry(), EventJournal(Path(folder.name) / 'routing.sqlite3'))
        litellm.callbacks.append(observer)
        self.addCleanup(folder.cleanup)
        self.addCleanup(lambda: litellm.callbacks.remove(observer))
        active = Router(model_list=[
            {'model_name': name, 'litellm_params': {'model': 'openai/' + name, 'api_key': 'test-only', 'mock_response': response}}
            for name, response in [('Qwen-A', 'litellm.InternalServerError'), ('Qwen-B', 'litellm.InternalServerError'), ('GLM-C', 'selected-node-backup')]
        ], routing_strategy='least-busy', num_retries=0)
        line = RoutingLine.model_validate({'id': 'node-backup-line', 'name': '节点独立备用', 'routing_strategy': 'priority',
            'canvas': {'nodes': [
                {'id': 'a', 'model': 'Qwen-A', 'priority': 2, 'x': 440, 'y': 40},
                {'id': 'b', 'model': 'Qwen-B', 'priority': 1, 'x': 440, 'y': 300},
                {'id': 'c', 'model': 'GLM-C', 'mode': 'backup', 'x': 760, 'y': 300}],
                'edges': [{'source': 'b', 'target': 'c', 'kind': 'fallback'}]}})
        active.apply(ChangeSet(settings=line_settings(RouteSettings(num_retries=0, retry_after=0), [line]), upsert=line_deployments(active, [line])))
        response = asyncio.run(active.acompletion(model=line.id, messages=[{'role': 'user', 'content': 'test'}]))
        self.assertEqual(response.choices[0].message.content, 'selected-node-backup')

    def test_published_canvas_drives_actual_fallback_without_restarting_router(self):
        active = Router(model_list=[
            {"model_name": "Qwen-Test", "litellm_params": {"model": "openai/qwen", "api_key": "test-only", "mock_response": "litellm.InternalServerError"}},
            {"model_name": "GLM-Test", "litellm_params": {"model": "openai/glm", "api_key": "test-only", "mock_response": "fallback-result"}},
        ], routing_strategy="latency-based-routing", num_retries=0)
        payload = self.payload(num_retries=0, fallbacks=[{"Qwen-Test": ["GLM-Test"]}])
        payload["canvas"] = {"nodes": [{"id": name, "model": model, "x": 450, "y": index * 180}
                              for index, (name, model) in enumerate((("q", "Qwen-Test"), ("g", "GLM-Test")))],
                             "edges": [{"source": "q", "target": "g", "kind": "fallback"}]}
        with patch("realai_private.route_config.runtime_settings", return_value=active):
            result = self.client.put("/private/routing/configuration", json=payload)
            self.assertEqual(result.status_code, 200, result.text)
            response = asyncio.run(active.acompletion(model="Qwen-Test", messages=[{"role": "user", "content": "test"}]))
        self.assertEqual(response.choices[0].message.content, "fallback-result")

    def test_canvas_repeated_models_have_independent_policies_and_detached_nodes_do_not_execute(self):
        from realai_private.route_config import execution_lines, line_deployments, line_settings
        canvas = RouteCanvas.model_validate({'nodes': [
            {'id': 'a', 'model': 'Qwen-Test', 'x': 500, 'y': 40, 'num_retries': 2,
             'allowed_fails': 7, 'cooldown_time': 11, 'retry_after': 3, 'timeout_seconds': 21},
            {'id': 'b', 'model': 'Qwen-Test', 'x': 500, 'y': 400, 'num_retries': 0, 'timeout_seconds': 43},
            {'id': 'c', 'model': 'Qwen-Test', 'x': 820, 'y': 40, 'mode': 'backup'},
            {'id': 'draft', 'model': 'Qwen-Test', 'x': 500, 'y': 900, 'mode': 'detached'},
        ], 'edges': [{'source': 'a', 'target': 'c'}]})
        lines = execution_lines(RouteSettings(), canvas, [])
        self.assertEqual(len(lines), 2)
        line = next(item for item in lines if item.id == "global-model-route")
        self.assertEqual(line.runtime_group()["models"], ["global-model-route__a", "global-model-route__b"])
        settings = line_settings(RouteSettings(), lines)
        self.assertEqual(settings['model_group_retry_policy'][line.runtime_model('a')]['DefaultRetries'], 2)
        deployments = line_deployments(self.router, lines)
        by_name = {item.model_name: item for item in deployments}
        self.assertEqual(by_name[line.runtime_model('a')].litellm_params.timeout, 21)
        self.assertEqual(by_name[line.runtime_model('b')].litellm_params.timeout, 43)
        info = by_name[line.runtime_model('a')].model_info.model_dump()
        self.assertEqual((info['allowed_fails'], info['cooldown_time'], info['realai_retry_after']), (7, 11, 3))
        with patch('realai_private.route_config.runtime_settings', return_value=self.router):
            worker = RouteSynchronizer()
            worker.row = {'revision': 1, 'settings': RouteSettings().model_dump(), 'canvas': canvas.model_dump(), 'lines': []}
            worker.apply()
            self.assertEqual(worker.revision, 1)
            result = asyncio.run(self.router.acompletion(model=line.id, messages=[{'role': 'user', 'content': 'test'}]))
        self.assertEqual(result.choices[0].message.content, 'line-selected')

    def test_advanced_configuration_preserves_canvas_nodes_and_individual_parameters(self):
        graph = {'nodes': [{'id': 'a', 'model': 'Qwen-Test', 'x': 500, 'y': 40, 'num_retries': 2, 'allowed_fails': 4}], 'edges': []}
        payload = {'revision': 0, 'yaml_text': yaml.safe_dump({'router_settings': RouteSettings().model_dump(), 'routing_canvas': graph})}
        response = self.client.put('/private/routing/configuration', json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        saved = self.client.get('/private/routing/configuration').json()
        document = yaml.safe_load(saved['yaml_text'])
        self.assertEqual(document['routing_canvas']['nodes'][0]['num_retries'], 2)
        self.assertEqual(document['routing_canvas']['nodes'][0]['allowed_fails'], 4)

    def test_real_http_failures_with_retries_reach_nonfirst_node_backup(self):
        import json
        import threading
        import time
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from realai_private.route_config import RoutingLine, line_deployments, line_settings
        from litellm.router_api import ChangeSet

        attempts = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                attempts.append(body['model'])
                failed = body['model'] != 'backup-c'
                payload = ({'error': {'message': 'synthetic failure', 'type': 'server_error'}} if failed else {
                    'id': 'http-regression', 'object': 'chat.completion', 'created': int(time.time()),
                    'model': body['model'], 'choices': [{'index': 0, 'message': {
                        'role': 'assistant', 'content': 'http-backup-recovered'}, 'finish_reason': 'stop'}],
                    'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2},
                })
                encoded = json.dumps(payload).encode()
                self.send_response(500 if failed else 200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        active = Router(model_list=[{'model_name': name, 'litellm_params': {
            'model': 'openai/' + upstream, 'api_key': 'test-only',
            'api_base': f'http://127.0.0.1:{server.server_port}/v1', 'max_retries': 0,
        }} for name, upstream in [('Qwen-A', 'failed-a'), ('Qwen-B', 'failed-b'), ('GLM-C', 'backup-c')]],
            routing_strategy='least-busy', num_retries=1, max_fallbacks=2)
        line = RoutingLine.model_validate({'id': 'http-line', 'name': '真实故障切换', 'routing_strategy': 'priority',
            'canvas': {'nodes': [
                {'id': 'a', 'model': 'Qwen-A', 'priority': 1, 'x': 440, 'y': 40},
                {'id': 'b', 'model': 'Qwen-B', 'priority': 2, 'x': 440, 'y': 400},
                {'id': 'c', 'model': 'GLM-C', 'mode': 'backup', 'x': 800, 'y': 400}],
                'edges': [{'source': 'b', 'target': 'c', 'kind': 'fallback'}]}})
        compiled = line_settings(RouteSettings(num_retries=1, retry_after=0, allowed_fails=1), [line])
        ceiling = compiled.pop('max_fallbacks')
        active.apply(ChangeSet(settings=compiled, assign={'max_fallbacks': ceiling},
                               upsert=line_deployments(active, [line])))
        self.assertGreaterEqual(active.max_fallbacks, 4)
        result = asyncio.run(active.acompletion(model=line.id, messages=[{'role': 'user', 'content': 'test'}]))
        self.assertEqual(result.choices[0].message.content, 'http-backup-recovered')
        self.assertIn('backup-c', attempts)
        second = asyncio.run(active.acompletion(model=line.id, messages=[{'role': 'user', 'content': 'cooldown'}]))
        self.assertEqual(second.choices[0].message.content, 'http-backup-recovered')

    def test_node_retry_policy_delay_and_cooldown_are_used_by_the_runtime(self):
        import litellm
        from unittest.mock import AsyncMock
        from litellm.router_api import ChangeSet
        from realai_private.route_config import RoutingLine, line_deployments, line_settings
        from realai_private.deployment_visibility import retry_sleep_seconds
        active = Router(model_list=[{'model_name': 'Qwen-fail', 'litellm_params': {
            'model': 'openai/fail', 'api_key': 'test-only', 'mock_response': 'litellm.InternalServerError',
        }}], num_retries=0)
        line = RoutingLine.model_validate({'id': 'node-retry-runtime', 'name': '节点重试执行',
            'canvas': {'nodes': [{'id': 'a', 'model': 'Qwen-fail', 'x': 500, 'y': 40,
                'num_retries': 2, 'allowed_fails': 100, 'cooldown_time': 13, 'retry_after': 7}], 'edges': []}})
        compiled = line_settings(RouteSettings(num_retries=0, retry_after=0), [line])
        ceiling = compiled.pop('max_fallbacks')
        active.apply(ChangeSet(settings=compiled, assign={'max_fallbacks': ceiling}, upsert=line_deployments(active, [line])))
        sleeper = AsyncMock()
        with patch.object(type(active._core._host), 'sleep', sleeper):
            with self.assertRaises(litellm.InternalServerError):
                asyncio.run(active.acompletion(model=line.id, messages=[{'role': 'user', 'content': 'test'}]))
        self.assertGreaterEqual(sleeper.await_count, 2)
        self.assertTrue(all(call.args[0] >= 7 for call in sleeper.await_args_list))
        self.assertEqual(retry_sleep_seconds(1, SimpleNamespace(_latest_call=({'model_info': {'realai_retry_after': 7}}, None))), 7)

    def test_database_model_cleanup_preserves_owned_route_clones(self):
        from unittest.mock import AsyncMock
        from litellm.proxy import proxy_server
        from litellm.router_api import ChangeSet
        from litellm.types.router import Deployment
        from realai_private.route_config import RoutingLine, line_deployments, line_settings

        originals = self.router.registry().deployments()
        line = RoutingLine.model_validate({'id': 'sync-line', 'name': '同步持久线路',
            'canvas': {'nodes': [{'id': 'a', 'model': 'Qwen-Test', 'x': 0, 'y': 0}], 'edges': []}})
        self.router.apply(ChangeSet(upsert=line_deployments(self.router, [line]),
                                    settings=line_settings(RouteSettings(), [line])))
        orphan = Deployment.model_validate({'model_name': 'deleted-original', 'model_info': {'id': 'orphan'},
            'litellm_params': {'model': 'openai/orphan', 'api_key': 'test-only', 'mock_response': 'orphan'}})
        self.router.apply(ChangeSet(upsert=[orphan]))
        config = proxy_server.ProxyConfig()
        with patch.object(proxy_server, 'llm_router', self.router), \
                patch.object(config, 'get_config', AsyncMock(return_value={'model_list': originals})):
            desired = asyncio.run(config._delete_deployment(db_models=[]))
        ids = self.router.registry().names(kind='ids')
        clone_id = next(item['model_info']['id'] for item in self.router.registry().deployments()
                        if item['model_name'] == 'sync-line__a')
        self.assertIn(clone_id, desired)
        self.assertIn(clone_id, ids)
        self.assertNotIn('orphan', ids)

    def test_internal_backup_grant_resolves_only_to_its_published_line(self):
        from litellm.router_api import ChangeSet, RoutingContext
        from realai_private.deployment_visibility import fallback_authorization_model
        from realai_private.route_config import RoutingLine, line_deployments, line_settings
        line = RoutingLine.model_validate({'id': 'auth-line', 'name': '权限线路',
            'canvas': {'nodes': [{'id': 'a', 'model': 'Qwen-Test', 'x': 0, 'y': 0}], 'edges': []}})
        self.router.apply(ChangeSet(upsert=line_deployments(self.router, [line]),
                                    settings=line_settings(RouteSettings(), [line])))
        context = RoutingContext(self.router)
        self.assertEqual(fallback_authorization_model('auth-line__a', context), 'auth-line')
        self.assertEqual(fallback_authorization_model('Qwen-Test', context), 'Qwen-Test')
        self.assertEqual(fallback_authorization_model('auth-line__unknown', context), 'auth-line__unknown')
        self.router.apply(ChangeSet(settings={'routing_groups': []}))
        self.assertEqual(fallback_authorization_model('auth-line__a', context), 'auth-line__a')

    def test_read_only_admin_cannot_publish_or_validate(self):
        self.role=LitellmUserRoles.PROXY_ADMIN_VIEW_ONLY
        for path in ("/preview","/rollback"):
            self.assertEqual(self.client.post("/private/routing"+path,json=self.payload()).status_code,403)
        self.assertEqual(self.client.put("/private/routing/configuration",json=self.payload()).status_code,403)

    def test_independent_worker_applies_saved_revision(self):
        self.client.put("/private/routing/configuration",json=self.payload(num_retries=5))
        worker=RouteSynchronizer()
        worker.row=self.repository.value
        second=Router(model_list=[],routing_strategy="simple-shuffle")
        with patch("realai_private.route_config.runtime_settings",return_value=second): worker.apply()
        self.assertEqual(second.settings().as_dict()["num_retries"],5)
        self.assertEqual(worker.revision,1)

    def test_deployment_preview_redacts_nested_credentials_without_rewriting_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'config.yaml'
            raw='general_settings:\n  database_url: postgresql://admin:secret@local/db\nmodel_list:\n  - model_name: Qwen\n    litellm_params:\n      api_key: must-not-expose\n      extra_headers:\n        Authorization: Bearer-secret\nrouter_settings:\n  timeout: 120\n'
            path.write_text(raw)
            with patch.dict('os.environ',{'REALAI_CONFIG_PATH':str(path)}):
                result=self.client.get('/private/routing/deployment-preview')
            self.assertEqual(result.status_code,200)
            self.assertNotIn('must-not-expose',result.text)
            self.assertNotIn('Bearer-secret',result.text)
            self.assertNotIn('postgresql://',result.text)
            self.assertIn('Qwen',result.text)
            self.assertEqual(path.read_text(),raw)

if __name__=="__main__": unittest.main()
