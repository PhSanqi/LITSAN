"""Isolated structured-input graph probe; no production imports or LLM extraction.

Run with Python stdlib. Dates are ISO days in this probe, not inferred from prose.
"""
import argparse
import hashlib
import json
import math
import sqlite3
from datetime import date
from pathlib import Path


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS source (account TEXT, project TEXT, id TEXT, body TEXT, PRIMARY KEY(account,project,id))")
        self.db.execute("CREATE TABLE IF NOT EXISTS claim (account TEXT, project TEXT, id TEXT, revision INTEGER, known_from TEXT, body TEXT, PRIMARY KEY(account,project,id,revision), UNIQUE(account,project,id,known_from))")

    def write(self, source, claims):
        scope = (source['account'], source['project'])
        for c in claims:
            if (c['account'], c['project']) != scope or c['source'] != source['id']:
                raise ValueError('source scope mismatch')
            if len(c['quote']) < 8 or c['quote'] not in source['text']:
                raise ValueError('quote not present in source')
            for field in ['known_from', 'valid_from']:
                date.fromisoformat(c[field])
            if c.get('valid_to'):
                date.fromisoformat(c['valid_to'])
                if c['valid_to'] <= c['valid_from']:
                    raise ValueError('invalid validity interval')
            if not all(isinstance(c[k], str) and c[k] for k in ['subject', 'object', 'predicate', 'domain', 'event', 'asserted_by']):
                raise ValueError('missing typed relation')
            if c['modality'] not in ['actual', 'planned', 'hypothetical'] or type(c['polarity']) is not bool:
                raise ValueError('invalid modality or polarity')
            if type(c['revision']) is not int or c['revision'] < 1:
                raise ValueError('invalid revision')
            validate_development(c)
        with self.db:
            prior = self.db.execute('SELECT body FROM source WHERE account=? AND project=? AND id=?', (*scope, source['id'])).fetchone()
            if prior and prior[0] != canonical(source):
                raise ValueError('immutable source changed')
            self.db.execute('INSERT OR IGNORE INTO source VALUES (?,?,?,?)', (*scope, source['id'], canonical(source)))
            for c in claims:
                key = (*scope, c['id'])
                prior = self.db.execute('SELECT body FROM claim WHERE account=? AND project=? AND id=? AND revision=?', (*key, c['revision'])).fetchone()
                if prior:
                    if prior[0] != canonical(c):
                        raise ValueError('immutable revision changed')
                    continue
                latest = self.db.execute('SELECT revision,known_from FROM claim WHERE account=? AND project=? AND id=? ORDER BY revision DESC LIMIT 1', key).fetchone()
                if (latest and (c['revision'] != latest[0] + 1 or c['known_from'] <= latest[1])) or (not latest and c['revision'] != 1):
                    raise ValueError('revision must advance with recording time')
                self.db.execute('INSERT INTO claim VALUES (?,?,?,?,?,?)', (*key, c['revision'], c['known_from'], canonical(c)))

    def history(self, account, project, known_at, context=None):
        date.fromisoformat(known_at)
        rows = self.db.execute('SELECT body FROM claim WHERE account=? AND project=? AND known_from<=? ORDER BY known_from,revision', (account, project, known_at))
        return [c for (body,) in rows if (c := json.loads(body)) and all(c.get('development', {}).get('context', {}).get(k) == v for k, v in (context or {}).items())]

    def snapshot(self, account, project, as_of, known_at, domain=None, context=None):
        date.fromisoformat(as_of)
        latest = {c['id']: c for c in self.history(account, project, known_at)}
        # Filter after revision selection so a changed context cannot revive stale facts.
        return [c for c in latest.values() if c['valid_from'] <= as_of and (not c.get('valid_to') or as_of < c['valid_to']) and (domain is None or c['domain'] == domain) and all(c.get('development', {}).get('context', {}).get(k) == v for k, v in (context or {}).items())]


ROLES = ['subject', 'object', 'asserted_by', 'event', 'domain', 'source', 'about_event']
STATES = ['planned', 'implemented', 'validated', 'failed', 'deployed', 'rolled_back', 'cancelled']
DEPTHS = ['overview', 'decision', 'rationale', 'implementation', 'validation', 'raw_evidence']
ARTIFACTS = ['requirement', 'decision', 'commit', 'file', 'symbol', 'test_run', 'build', 'release', 'incident']
DEVELOPMENT_LINKS = ['implements', 'tests', 'supports', 'refutes', 'includes', 'deploys', 'rolls_back', 'depends_on', 'motivates']
CONTEXT_FIELDS = ['repository', 'branch', 'commit', 'environment']
KINDS = ['entity', 'claim', 'event', 'domain', 'source', 'time_context', 'polarity_assertion', 'modality_state', 'confidence_assessment', 'information_view', 'development_artifact', 'revision_context']
RELATIONS = ROLES + ['validity_time', 'recorded_time', 'polarity', 'modality', 'confidence', 'information_depth', 'artifact', 'revises'] + CONTEXT_FIELDS + DEVELOPMENT_LINKS


def validate_development(c):
    for key in ['development_state', 'information_depth', 'assessment']:
        if key not in c:
            continue
        value = c[key]
        if key == 'development_state' and value not in STATES:
            raise ValueError('invalid development state')
        if key == 'information_depth' and value not in DEPTHS:
            raise ValueError('invalid information depth')
        if key == 'assessment':
            if not isinstance(value, dict) or not all(isinstance(value.get(k), str) and value[k] for k in ['assessor', 'method', 'evidence_ref', 'quote', 'assessed_at']):
                raise ValueError('assessment requires provenance')
            if value['evidence_ref'] != c['source'] or len(value['quote']) < 8 or value['quote'] not in c['quote']:
                raise ValueError('assessment must cite this evidence')
            date.fromisoformat(value['assessed_at'])
            if value['assessed_at'] > c['known_from']:
                raise ValueError('future assessment in historical claim')
            score = value.get('score')
            if score is not None and (type(score) not in [int, float] or not math.isfinite(score) or not 0 <= score <= 1):
                raise ValueError('invalid confidence score')
    dev = c.get('development')
    if dev is None:
        return
    if not isinstance(dev, dict):
        raise ValueError('invalid development payload')
    def artifact(a):
        if not isinstance(a, dict) or a.get('kind') not in ARTIFACTS or not isinstance(a.get('id'), str) or not a['id']:
            raise ValueError('invalid development artifact')
    artifact(dev.get('target'))
    context = dev.get('context', {})
    if not isinstance(context, dict) or set(context) - set(CONTEXT_FIELDS) or not all(isinstance(v, str) and v for v in context.values()):
        raise ValueError('invalid revision context')
    links = dev.get('links', [])
    if not isinstance(links, list):
        raise ValueError('invalid development links')
    for link in links:
        if not isinstance(link, dict) or link.get('relation') not in DEVELOPMENT_LINKS:
            raise ValueError('invalid development relation')
        artifact(link.get('target'))


def graph_view(claims):
    nodes, edges = {}, []
    def node(scope, kind, label, identity=None, payload=None):
        id = hashlib.sha256(canonical([scope, kind, identity if identity is not None else label]).encode()).hexdigest()[:20]
        nodes[id] = {'id': id, 'kind': kind, 'label': label, 'scope': scope}
        if payload is not None:
            nodes[id]['payload'] = payload
        return id
    revisions = {}
    for c in claims:
        scope = [c['account'], c['project']]
        target = node(scope, 'claim', c['id'] + ':' + str(c['revision']))
        nodes[target]['claim'] = c
        revisions[(*scope, c['id'], c['revision'])] = target
        for role in ROLES:
            if role not in c:
                continue
            kind = 'entity' if role in ['subject', 'object', 'asserted_by'] else role
            if role == 'about_event':
                kind = 'event'
            src = node(scope, kind, c[role])
            edges.append({'source': src, 'target': target, 'relation': role})
        # Each qualifier is a scoped assertion instance, never a shared global hub.
        facets = [
            ('time_context', 'validity_time', {'start': c.get('valid_from'), 'end': c.get('valid_to'), 'precision': 'day' if c.get('valid_from') else 'unknown'}),
            ('time_context', 'recorded_time', {'at': c.get('known_from'), 'precision': 'day' if c.get('known_from') else 'unknown'}),
            ('polarity_assertion', 'polarity', {'value': 'affirmed' if c.get('polarity') is True else 'negated' if c.get('polarity') is False else 'unknown', 'predicate': c.get('predicate'), 'evidence_ref': c.get('source')}),
            ('modality_state', 'modality', {'value': c.get('modality', 'unknown'), 'development_state': c.get('development_state', 'unknown')}),
            ('confidence_assessment', 'confidence', c.get('assessment', {'method': 'unassessed'})),
            ('information_view', 'information_depth', {'value': c.get('information_depth', 'unknown'), 'evidence_ref': c.get('source')})
        ]
        for kind, relation, payload in facets:
            src = node(scope, kind, relation, identity=[target, relation], payload=payload)
            edges.append({'source': src, 'target': target, 'relation': relation})
        dev = c.get('development')
        if dev:
            def artifact(a):
                return node(scope, 'development_artifact', a['id'], identity=[dev.get('context', {}).get('repository'), a['kind'], a['id']], payload=a)
            item = artifact(dev['target'])
            edges.append({'source': item, 'target': target, 'relation': 'artifact'})
            for role, value in dev.get('context', {}).items():
                context = node(scope, 'revision_context', value, identity=[dev.get('context', {}).get('repository'), role, value], payload={'role': role, 'value': value})
                edges.append({'source': context, 'target': target, 'relation': role})
            for link in dev.get('links', []):
                edges.append({'source': item, 'target': artifact(link['target']), 'relation': link['relation'], 'evidence_claim': target})
    for (*key, revision), target in revisions.items():
        prior = revisions.get((*key, revision - 1))
        if prior:
            edges.append({'source': target, 'target': prior, 'relation': 'revises'})
    return {'nodes': list(nodes.values()), 'edges': edges}


def select(claims, role, value, predicate, modality='actual', polarity=True):
    if role not in ROLES:
        raise ValueError('unknown relation role')
    graph = graph_view(claims)
    nodes = {n['id']: n for n in graph['nodes']}
    return [nodes[e['target']]['claim'] for e in graph['edges']
            if e['relation'] == role and nodes[e['source']]['label'] == value
            and nodes[e['target']]['claim']['predicate'] == predicate
            and nodes[e['target']]['claim']['modality'] == modality
            and nodes[e['target']]['claim']['polarity'] is polarity]


def probe(output):
    output.mkdir(parents=True, exist_ok=True)
    path = output / 'probe.sqlite'
    if path.exists():
        raise ValueError('choose a fresh output directory; prior evidence is immutable')
    store = Store(path)
    base = dict(account='probe', project='travel', revision=1, known_from='2025-01-20', valid_from='2025-01-10', valid_to=None, subject='Alice', object='Rome', predicate='visited', domain='travel', event='trip-1', asserted_by='Bob', modality='actual', polarity=True)
    rows = [
        dict(base, id='trip', source='s1', quote='Bob said Alice visited Rome on January 10.'),
        dict(base, id='speech', source='s1', quote='Bob spoke in Paris about that trip.', subject='Bob', object='Paris', predicate='spoke_at', event='conversation-1', about_event='trip-1'),
        dict(base, id='plan', source='s2', quote='Alice plans to visit Oslo in April.', object='Oslo', event='trip-2', modality='planned'),
        dict(base, id='denied', source='s3', quote='Alice did not visit Berlin.', object='Berlin', event='trip-3', polarity=False),
        dict(base, id='travel-pref', source='s4', quote='Alice dislikes difficult travel conditions.', object='difficult conditions', predicate='dislikes', event='preference-1'),
        dict(base, id='book-pref', source='s5', quote='Alice likes books about parallel universes.', object='parallel universes', predicate='likes', domain='books', event='preference-2'),
        dict(base, id='home-rome', source='s6', quote='Alice lives in Rome.', predicate='lives_in', event='residence'),
        dict(base, id='home-rome', source='s7', revision=2, known_from='2025-03-01', valid_to='2025-02-01', quote='Alice moved from Rome to Paris on February 1.', predicate='lives_in', event='residence'),
        dict(base, id='home-paris', source='s7', known_from='2025-03-01', valid_from='2025-02-01', quote='Alice moved from Rome to Paris on February 1.', object='Paris', predicate='lives_in', event='residence'),
        dict(base, id='trip', source='private', project='other', quote='Alice visited Tokyo in the other project.', object='Tokyo'),
    ]
    sources = {}
    for c in rows:
        key = (c['account'], c['project'], c['source'])
        sources.setdefault(key, {'account': c['account'], 'project': c['project'], 'id': c['source'], 'text': ''})['text'] += c['quote'] + '\n'
    for c in rows:
        store.write(sources[(c['account'], c['project'], c['source'])], [c])
    store.db.close()
    store = Store(path)
    now = store.snapshot('probe', 'travel', '2025-03-10', '2025-03-10')
    checks = {}
    def check(name, condition):
        assert condition, name
        checks[name] = True
    check('actual visit differs from speech location', [c['object'] for c in select(now, 'subject', 'Alice', 'visited')] == ['Rome'])
    check('speaker differs from subject', not select(now, 'subject', 'Bob', 'visited'))
    check('discussion is explicitly linked to its topic event', [c['object'] for c in select(now, 'about_event', 'trip-1', 'spoke_at')] == ['Paris'])
    check('speaker provenance remains queryable', len(select(now, 'asserted_by', 'Bob', 'visited')) == 1)
    check('planned events not treated as completed', [c['object'] for c in select(now, 'subject', 'Alice', 'visited', modality='planned')] == ['Oslo'])
    check('negative evidence remains queryable', [c['object'] for c in select(now, 'subject', 'Alice', 'visited', polarity=False)] == ['Berlin'])
    check('unknown alias not guessed', not select(now, 'subject', 'Alicia', 'visited'))
    books = store.snapshot('probe', 'travel', '2025-03-10', '2025-03-10', domain='books')
    check('domain prevents travel preference leaking into books', [c['object'] for c in books] == ['parallel universes'])
    check('current residence includes late-arriving correction', [c['object'] for c in select(now, 'subject', 'Alice', 'lives_in')] == ['Paris'])
    before_known = store.snapshot('probe', 'travel', '2025-02-15', '2025-02-20')
    check('historical knowledge excludes future-recorded correction', [c['object'] for c in select(before_known, 'subject', 'Alice', 'lives_in')] == ['Rome'])
    historical = store.snapshot('probe', 'travel', '2025-01-15', '2025-03-10')
    check('historical validity survives correction', [c['object'] for c in select(historical, 'subject', 'Alice', 'lives_in')] == ['Rome'])
    check('project isolation', all(c['object'] != 'Tokyo' for c in now))
    before = store.db.execute('SELECT count(*) FROM claim').fetchone()[0]
    store.write(sources[('probe', 'travel', 's1')], [rows[0]])
    check('idempotent write after reopening database', before == store.db.execute('SELECT count(*) FROM claim').fetchone()[0])
    for name, changed in [('unsupported quote rejected', dict(rows[0], quote='invented unsupported quote')), ('cross-project source rejected', dict(rows[0], project='intruder')), ('in-place revision rewrite rejected', dict(rows[0], object='Madrid'))]:
        try:
            store.write(sources[('probe', 'travel', 's1')], [changed])
        except ValueError:
            checks[name] = True
        else:
            raise AssertionError(name)
    check('rejected writes leave claims intact', before == store.db.execute('SELECT count(*) FROM claim').fetchone()[0])
    graph = graph_view(now)
    (output / 'graph.json').write_text(json.dumps(graph, ensure_ascii=False, indent=2))
    result = {'contract': 'litsan-relation-probe-v2', 'input': 'hand-authored synthetic structured claims; NOT automatic extraction', 'checks': checks, 'nodes': len(graph['nodes']), 'edges': len(graph['edges']), 'gnn_status': 'separate synthetic role-ranking test', 'production_changed': False}
    (output / 'results.json').write_text(json.dumps(result, indent=2))
    print(json.dumps({'checks_passed': len(checks), 'nodes': result['nodes'], 'edges': result['edges']}))
    store.db.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    probe(parser.parse_args().output)
