import asyncio
import csv
import math
import re
from urllib.parse import urlsplit


def sample(rows, device, chip, **metrics):
    labels = {'npu_id': device, 'chip_id': chip}
    for name, raw in metrics.items():
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if math.isfinite(value) and value >= 0:
            rows.append({'name': 'npu_chip_info_' + name, 'labels': labels, 'value': value})


def parse_gpu(text):
    rows = []
    for fields in csv.reader(text.splitlines(), skipinitialspace=True):
        if len(fields) != 6 or not fields[0].strip().isdigit():
            continue
        index, utilization, used, total, temperature, power = (field.strip() for field in fields)
        sample(rows, index, index, utilization=utilization, hbm_used_memory=used,
               hbm_total_memory=total, temperature=temperature, power=power)
    return rows


def parse_ascend(text):
    rows = []
    card = None
    for line in text.splitlines():
        cells = [cell.strip() for cell in line.strip().strip('|').split('|')]
        if len(cells) < 3:
            continue
        header = re.fullmatch(r'(\d+)\s+\S.*', cells[0])
        chip = re.fullmatch(r'(\d+)(?:\s+(?:\d+|-|N/A))?', cells[0])
        if header and re.fullmatch(r'[A-Za-z][A-Za-z -]*', cells[1]):
            power, temperature, *_ = cells[2].split() + [None, None]
            card = header[1], cells[1], power, temperature
        elif card and chip and re.fullmatch(r'[\da-fA-F:.]+', cells[1]):
            memory = re.search(r'(\d+)\s*/\s*(\d+)\s*$', ' '.join(cells[2:]))
            core = cells[2].split()
            sample(rows, card[0], chip[1], utilization=core[0] if core else None,
                   hbm_used_memory=memory[1] if memory else None, hbm_total_memory=memory[2] if memory else None,
                   health_status=0 if card[1].lower() == 'ok' else 1, power=card[2], temperature=card[3])
    return rows


def host_key(value):
    import asyncssh
    try:
        return asyncssh.import_public_key(value)
    except (ValueError, asyncssh.KeyImportError):
        raise ValueError('请填写服务器 SSH 主机公钥，例如 ssh-ed25519 开头的公钥') from None


async def collect_ssh(source, credential):
    import asyncssh
    target = urlsplit(source['url'])
    key = host_key(source['ssh_host_key'])
    command = ('LC_ALL=C nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw '
               '--format=csv,noheader,nounits' if source['kind'] == 'gpu' else 'LC_ALL=C npu-smi info')
    options = {}
    if source.get('ssh_auth') == 'key':
        try:
            options['client_keys'] = [asyncssh.import_private_key(credential)]
        except (ValueError, asyncssh.KeyImportError):
            raise ValueError('SSH 私钥无效，请填写完整的无口令私钥') from None
    else:
        options.update(password=credential, client_keys=[])
    try:
        async with asyncio.timeout(source['timeout_seconds']):
            async with asyncssh.connect(target.hostname, port=target.port or 22, username=target.username,
                                        config=None, agent_path=None, known_hosts=([key], [], []), **options) as connection:
                async with connection.create_process(command, stderr=asyncssh.DEVNULL) as process:
                    output = await process.stdout.read(1024 * 1024)
                    if len(output) >= 1024 * 1024:
                        raise ValueError('设备命令输出过大')
                    result = await process.wait()
                    if result.exit_status:
                        raise ValueError('设备查询命令执行失败，请检查驱动、命令路径及 SSH 账号权限')
    except asyncssh.HostKeyNotVerifiable:
        raise ValueError('SSH 主机公钥不匹配，请核对服务器公钥') from None
    except asyncssh.PermissionDenied:
        raise ValueError('SSH 登录失败，请核对账号和认证凭据') from None
    except TimeoutError:
        raise ValueError('SSH 连接或设备查询超时') from None
    except (OSError, asyncssh.Error):
        raise ValueError('SSH 连接失败，请检查主机地址、端口和网络') from None
    rows = parse_gpu(output) if source['kind'] == 'gpu' else parse_ascend(output)
    if not rows:
        raise ValueError('设备命令未返回可识别的设备指标，请检查驱动版本与设备状态')
    return rows
