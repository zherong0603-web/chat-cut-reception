"""Pure helpers shared by the local shift report runner and offline tests."""


def review_input(slot, result):
    """Send only aggregate metrics. Keep all contact details on device."""
    report = result['report']
    summary = {'slot': slot, 'health': result.get('health'), 'date': report.get('report_date')}
    metrics = {
        'inbound': ('events', 'customers'),
        'openings': ('customers', 'messages'),
        'leads': ('customers', 'wecom_added_customers', 'sidebar_tag_only_customers'),
        'replies': ('sent', 'uncertain', 'failed', 'confirmed_initial_customers',
                    'median_initial_ms', 'confirmed_after_open_customers', 'median_after_open_ms'),
        'data_availability': ('business_totals_verified',),
    }
    for period in ('evening', 'overnight', 'morning', 'night_shift'):
        row = report if period == 'evening' else report.get(period, {})
        summary[period] = {group: {key: row.get(group, {}).get(key) for key in keys
                                   if type(row.get(group, {}).get(key)) in (int, float, bool)}
                           for group, keys in metrics.items()}
        summary[period]['window'] = row.get('window_local')
    return summary


def reviewed(report, evidence, cached):
    return bool(evidence and (report.get('automated_review') or {}).get('reviewed_evidence_id') == evidence
                and cached.get('evidence_id') == evidence and cached.get('text') and not cached.get('error'))


def prior_delivery(rows, key):
    """A changed snapshot must not trigger a second daily notification."""
    if not key.startswith('chatcut:daily:'):
        return False
    prefix = key.rsplit(':', 1)[0] + ':'
    return any(row.get('post_started') and row.get('key', '').startswith(prefix)
               and row['key'] != key for row in rows)


def action_text(complete, uncertain, failed, healthy):
    issues = []
    if uncertain:
        issues.append(f'{uncertain}条状态不确定，禁止补发')
    if failed:
        issues.append(f'{failed}条回复失败')
    if not healthy:
        issues.append('检查异常账号')
    if not complete:
        issues.append('夜班覆盖待核实')
    return '。'.join(issues) + '。' if issues else '无需本人操作。'
