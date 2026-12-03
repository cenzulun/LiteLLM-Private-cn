import asyncio
import unittest

import asyncssh

from realai_private.device_ssh import collect_ssh


ASCEND = """| NPU     Name              | Health  | Power(W)   Temp(C)  | Hugepages-Usage(page) |
| 0       910B3             | OK      | 102.4      57       | 0    / 0              |
| 0                         | 0000:c1:00.0 | 70           | 123 / 512 | 3420 / 65536 |
"""
GPU = '0, 34, 1024, 24576, 56, 118.5\n1, 66, 2048, 24576, 58, [N/A]\n'


class PasswordServer(asyncssh.SSHServer):
    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        return username == 'monitor' and password == 'fixture-password'


class DeviceSshTests(unittest.IsolatedAsyncioTestCase):
    async def test_authenticated_fixed_commands_report_device_usage(self):
        key = asyncssh.generate_private_key('ssh-ed25519')
        commands = []

        def execute(process):
            commands.append(process.command)
            process.stdout.write(ASCEND if process.command.endswith('npu-smi info') else GPU)
            process.exit(0)

        async with await asyncssh.listen('127.0.0.1', 0, server_factory=PasswordServer,
                                         server_host_keys=[key], process_factory=execute) as server:
            source = {'url': f'ssh://monitor@127.0.0.1:{server.get_port()}',
                      'ssh_host_key': key.export_public_key().decode(), 'timeout_seconds': 5}
            ascend, gpu = await asyncio.gather(
                collect_ssh({**source, 'kind': 'npu'}, 'fixture-password'),
                collect_ssh({**source, 'kind': 'gpu'}, 'fixture-password'),
            )
            self.assertTrue(any(row['name'].endswith('hbm_used_memory') and row['value'] == 3420 for row in ascend))
            self.assertEqual([row['value'] for row in gpu if row['name'].endswith('utilization')], [34, 66])
            with self.assertRaisesRegex(ValueError, '主机公钥不匹配'):
                await collect_ssh({**source, 'kind': 'npu', 'ssh_host_key':
                                   asyncssh.generate_private_key('ssh-ed25519').export_public_key().decode()}, 'fixture-password')
            self.assertEqual(len(commands), 2)
            self.assertIn('LC_ALL=C npu-smi info', commands)
            self.assertTrue(any(command.startswith('LC_ALL=C nvidia-smi --query-gpu=') for command in commands))
