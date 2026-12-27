"""Synthetic development-history checks for the shared graph projection."""
import argparse
import json
from pathlib import Path

from litsan_relation_probe import Store, graph_view, KINDS, DEPTHS


def probe(output):
    output.mkdir(parents=True, exist_ok=True)
    path = output / 'development.sqlite'
    if path.exists():
        raise ValueError('choose a fresh output directory')
    store = Store(path)
    rows, sources, checks = [], {}, {}

    def add(id, day, quote, kind, target, revision=1, state='implemented', depth='implementation', links=(), context=None, score=None, **values):
        source = dict(account='probe', project='engineering', id=f'{id}:{revision}:source', text=quote)
        c = dict(account='probe', project='engineering', id=id, revision=revision,
                 known_from=day, valid_from=day, valid_to=None, source=source['id'], quote=quote,
                 subject=target, object='R1', predicate='supports_requirement', domain='development',
                 event=id, asserted_by='engineer', modality='actual', polarity=True,
                 development_state=state, information_depth=depth,
                 development={'target': {'kind': kind, 'id': target},
                              'context': context or {'repository': 'repo', 'branch': 'main', 'environment': 'dev'},
                              'links': [{'relation': r, 'target': {'kind': k, 'id': t}} for r, k, t in links]})
        c.update(values)
        if score is not None:
            c['assessment'] = dict(score=score, assessor=c['asserted_by'], method='test_report' if state in ['failed', 'validated'] else 'self_report', evidence_ref=source['id'], quote=quote, assessed_at=day)
        store.write(source, [c])
        rows.append(c); sources[source['id']] = source
        return c

    plan = add('plan', '2025-04-01', 'R2 is planned; no implementation has been reported.', 'requirement', 'R2', state='planned', depth='overview', modality='planned', object='R2')
    add('decision', '2025-04-01', 'Decision D1 uses a queue to implement requirement R1.', 'decision', 'D1', depth='decision', links=[('motivates', 'commit', 'C1')])
    add('reason', '2025-04-01', 'D1 chose a queue because retries must preserve request order.', 'decision', 'D1', depth='rationale')
    c1context = {'repository': 'repo', 'branch': 'main', 'commit': 'C1', 'environment': 'dev'}
    c1 = add('c1-support', '2025-04-02', 'Engineer reports C1 implements R1; tests have not run.', 'commit', 'C1', links=[('implements', 'requirement', 'R1')], context=c1context, score=0.65)
    add('c1-support', '2025-04-03', 'Test T1 shows C1 does not satisfy R1 under concurrent retries.', 'commit', 'C1', revision=2, state='failed', depth='validation', context=c1context, polarity=False, valid_from='2025-04-02', asserted_by='test-runner', score=0.99)
    add('test1', '2025-04-03', 'T1 fails on C1 under concurrent retries in the dev environment.', 'test_run', 'T1', state='failed', depth='raw_evidence', context=c1context, links=[('tests', 'commit', 'C1')], polarity=False, asserted_by='test-runner')
    c2context = dict(c1context, commit='C2')
    add('c2-support', '2025-04-04', 'C2 implements R1 with bounded retries after the C1 failure.', 'commit', 'C2', context=c2context, links=[('implements', 'requirement', 'R1'), ('depends_on', 'commit', 'C1')])
    add('test2', '2025-04-05', 'T2 passes the concurrent retry test on C2 in dev.', 'test_run', 'T2', state='validated', depth='validation', context=c2context, links=[('tests', 'commit', 'C2')], asserted_by='test-runner', score=0.98)
    add('release', '2025-04-05', 'Release V1 contains C2; deployment is planned for tomorrow.', 'release', 'V1', state='planned', depth='overview', modality='planned', context=c2context, links=[('includes', 'commit', 'C2')])
    prod = dict(c2context, environment='production')
    add('deployment', '2025-04-06', 'V1 containing C2 is deployed to production on April 6.', 'release', 'V1', state='deployed', context=prod, links=[('deploys', 'build', 'B1')])
    add('deployment', '2025-04-07', 'V1 was deployed from April 6 until its rollback on April 7.', 'release', 'V1', revision=2, state='deployed', context=prod, valid_from='2025-04-06', valid_to='2025-04-07')
    add('rollback', '2025-04-07', 'Incident I1 rolls back V1 in production on April 7.', 'incident', 'I1', state='rolled_back', depth='raw_evidence', context=prod, links=[('rolls_back', 'release', 'V1')])
    add('location', '2025-04-02', 'The working implementation is on the feature branch.', 'symbol', 'retry', context=dict(c1context, branch='feature'))
    add('location', '2025-04-04', 'The working implementation has moved to the main branch.', 'symbol', 'retry', revision=2, context=c2context)

    store.db.close()
    store = Store(path)
    def check(name, value):
        assert value, name
        checks[name] = True
    def snapshot(day='2025-04-08', known='2025-04-08', **kw):
        return {c['id']: c for c in store.snapshot('probe', 'engineering', day, known, **kw)}

    now = snapshot()
    check('unimplemented plan remains planned', now['plan']['modality'] == 'planned' and now['plan']['development_state'] == 'planned')
    check('lack of implementation is not fabricated negative evidence', now['plan']['polarity'] is True)
    check('test failure negates a specific version', now['c1-support']['polarity'] is False and now['c1-support']['development']['context']['commit'] == 'C1')
    check('corrected version does not erase failed version', now['c2-support']['polarity'] is True and now['c1-support']['polarity'] is False)
    check('history excludes future failure', snapshot('2025-04-02', '2025-04-02')['c1-support']['assessment']['score'] == 0.65)
    check('new assessment has its own source and assessor', now['c1-support']['assessment']['score'] == 0.99 and now['c1-support']['assessment']['assessor'] == 'test-runner')
    check('validated dev commit does not imply production validation', not any(c['development_state'] == 'validated' for c in snapshot(context={'environment': 'production'}).values()))
    check('planned release does not imply deployment', not any(c['development_state'] == 'deployed' for c in snapshot('2025-04-05', '2025-04-05').values()))
    check('rollback removes deployment from current validity', 'deployment' not in now and now['rollback']['development_state'] == 'rolled_back')
    check('rollback preserves past deployment', snapshot('2025-04-06')['deployment']['development_state'] == 'deployed')
    check('context filter does not revive superseded branch', 'location' not in snapshot(context={'branch': 'feature'}))
    check('historical branch remains accessible', snapshot('2025-04-02', '2025-04-02', context={'branch': 'feature'})['location']['revision'] == 1)
    check('project isolation', store.history('probe', 'other-project', '2025-04-08') == [])

    history = store.history('probe', 'engineering', '2025-04-08')
    graph = graph_view(history)
    nodes = {n['id']: n for n in graph['nodes']}
    facets = {'time_context', 'polarity_assertion', 'modality_state', 'confidence_assessment', 'information_view'}
    check('all five dimensions are first-class nodes', facets <= {n['kind'] for n in nodes.values()})
    check('qualifier instances are not collapsed into boolean or score hubs', sum(n['kind'] in facets for n in nodes.values()) == len(history) * 6)
    check('every edge preserves account and project scope', all(nodes[e['source']]['scope'] == nodes[e['target']]['scope'] for e in graph['edges']))
    check('all information depth views survive storage', {n['payload']['value'] for n in nodes.values() if n['kind'] == 'information_view'} == set(DEPTHS))
    check('depth does not generate confidence', all('score' not in n['payload'] for n in nodes.values() if n['kind'] == 'information_view'))
    check('both validity and recording time are graph relations', {'validity_time', 'recorded_time'} <= {e['relation'] for e in graph['edges']})
    check('revision chain remains explicit', sum(e['relation'] == 'revises' for e in graph['edges']) == 3)
    links = {(nodes[e['source']]['label'], e['relation'], nodes[e['target']]['label']) for e in graph['edges']}
    check('requirement commit test release rollback paths exist', {('C2', 'implements', 'R1'), ('T2', 'tests', 'C2'), ('V1', 'includes', 'C2'), ('I1', 'rolls_back', 'V1')} <= links)
    check('development links retain supporting claims', all(e.get('evidence_claim') in nodes for e in graph['edges'] if e['relation'] in ['implements', 'tests', 'includes', 'rolls_back']))
    check('graph schema supports every emitted node type', {n['kind'] for n in nodes.values()} <= set(KINDS))
    current_graph = graph_view(list(now.values()))
    current_nodes = {n['id']: n for n in current_graph['nodes']}
    check('superseded implementation link is not current evidence', {current_nodes[e['source']]['label'] for e in current_graph['edges'] if e['relation'] == 'implements'} == {'C2'})

    before = len(history)
    store.write(sources[plan['source']], [plan])
    check('replayed plan is idempotent after reopen', len(store.history('probe', 'engineering', '2025-04-08')) == before)
    for name, changed in [
        ('confidence must be finite', dict(c1, assessment=dict(c1['assessment'], score=float('nan')))),
        ('confidence cannot exceed one', dict(c1, assessment=dict(c1['assessment'], score=1.5))),
        ('confidence must cite its source', dict(c1, assessment=dict(c1['assessment'], evidence_ref='other'))),
        ('confidence cannot use future assessment', dict(c1, assessment=dict(c1['assessment'], assessed_at='2026-01-01'))),
        ('unknown state is rejected', dict(c1, development_state='assumed_done')),
        ('unknown depth is rejected', dict(c1, information_depth='trustworthy')),
        ('malformed development context rejected', dict(c1, development=dict(c1['development'], context=[]))),
    ]:
        try:
            store.write(sources[c1['source']], [changed])
        except ValueError:
            checks[name] = True
        else:
            raise AssertionError(name)
    check('failed validations preserve stored history', store.history('probe', 'engineering', '2025-04-08') == history)
    result = dict(contract='litsan-development-probe-v1', input='hand-authored synthetic development history', checks=checks, claims=len(history), nodes=len(nodes), edges=len(graph['edges']), production_changed=False)
    (output / 'graph.json').write_text(json.dumps(graph, indent=2))
    (output / 'results.json').write_text(json.dumps(result, indent=2))
    print(json.dumps({k: len(v) if k == 'checks' else v for k, v in result.items()}))
    store.db.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    probe(parser.parse_args().output)
