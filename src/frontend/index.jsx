/**
 * Launchslip byline UI (Confluence content byline item, UI Kit).
 *
 * Shows a publish gate indicator (Blocked / Ready to publish) at the top, the
 * page's launch readiness, every feature claim with its Jira ticket,
 * safer wording for claims that are not shipped, and a "Sign off" button.
 * Sign-off and the claim overrides are only shown to page editors
 * (analysis.canEdit from the resolver); the backend enforces the same rule.
 * Only @forge/react components are used (UI Kit cannot render HTML tags).
 */
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ErrorMessage,
  Heading,
  Inline,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  Em,
  Strike,
  Strong,
  xcss
} from '@forge/react';
import { invoke, view } from '@forge/bridge';

// Label + Lozenge colour for each claim status (kept in sync with src/lib/scoring.js).
const LABELS = { shipped: 'Shipped', at_risk: 'At risk', cut: 'Cut' };
const STATUS_APPEARANCE = { shipped: 'success', at_risk: 'moved', cut: 'removed' };

// Compact card style for each claim row (xcss only accepts design tokens).
const rowStyle = xcss({
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius',
  padding: 'space.100'
});

/**
 * Link to a Jira issue. siteUrl comes from view.getContext(); if it is not
 * available a relative "/browse/KEY" still works because Jira and Confluence
 * share the same *.atlassian.net host.
 */
function issueUrl(siteUrl, key) {
  return `${siteUrl ? siteUrl.replace(/\/$/, '') : ''}/browse/${encodeURIComponent(key)}`;
}

/** Map a readiness percentage to a Lozenge colour ("appearance"). */
function readinessAppearance(readiness) {
  if (readiness.passes) return 'success';
  if (readiness.counts.cut > 0) return 'removed';
  return 'moved';
}

/**
 * Prominent publish gate indicator shown at the top of the byline popup.
 * Kept to a single short title line: the per-claim detail (status, safer
 * wording) is already shown in the claim rows below, so it is not repeated here.
 */
const PublishGate = ({ gate }) => {
  if (!gate) return null;
  const ok = gate.verdict === 'ok';
  const blockerCount = (gate.blockers || []).length;
  // Singular / plural wording so "1 claim needs" and "4 claims need" both read naturally.
  const title = ok
    ? `✅ Ready to publish: all ${gate.total} ${gate.total === 1 ? 'claim' : 'claims'} shipped`
    : `⛔ Blocked: ${blockerCount} ${blockerCount === 1 ? 'claim needs' : 'claims need'} fixing before publishing`;
  return <SectionMessage appearance={ok ? 'success' : 'error'} title={title} />;
};

// Below this confidence an automatic match is flagged as "weak" so the writer double-checks it.
const WEAK_MATCH_THRESHOLD = 0.7;

/**
 * Short text shown after the ticket link, e.g. "· In Progress · weak match · overdue".
 * Raw confidence percentages are not shown; only a hint when an automatic match is weak.
 * Manual links are chosen by the writer, so they are never flagged as weak.
 */
function matchDetails(match) {
  const parts = [match.statusName];
  if (!match.manual && typeof match.confidence === 'number' && match.confidence < WEAK_MATCH_THRESHOLD) {
    parts.push('weak match');
  }
  if (match.overdue) parts.push('overdue');
  return `· ${parts.join(' · ')}`;
}

/**
 * Teamwork Graph context for an at-risk / cut claim (claim.graph from the
 * resolver): "Owner: <name> · Team: <a, b>" and "Related work: KEY (status) ...".
 * Renders nothing when there is no graph data (null, or all parts empty), so
 * the row looks exactly as before when Teamwork Graph is unavailable.
 */
const GraphInfo = ({ graph, siteUrl }) => {
  if (!graph) return null;
  const owner = graph.owner && graph.owner.name ? `${graph.owner.name}${graph.owner.role === 'reporter' ? ' (reporter)' : ''}` : null;
  const teams = Array.isArray(graph.teams) ? graph.teams : [];
  const related = Array.isArray(graph.related) ? graph.related : [];
  // "Owner: Ana · Team: Payments, Web" - only the parts we have.
  const people = [owner ? `Owner: ${owner}` : null, teams.length ? `Team: ${teams.join(', ')}` : null].filter(Boolean).join(' · ');
  if (!people && related.length === 0) return null;
  return (
    <Stack space="space.025">
      {people ? (
        <Text size="small">
          <Em>{people}</Em>
        </Text>
      ) : null}
      {related.length > 0 ? (
        <Inline space="space.050" alignBlock="center" shouldWrap>
          <Text size="small">Related work:</Text>
          {related.map((r) => (
            <Inline key={`${r.relation}-${r.key}`} space="space.025" alignBlock="center">
              <Link href={issueUrl(siteUrl, r.key)} openNewTab>
                {r.key}
              </Link>
              <Text size="small">{`(${[r.relation !== 'related' ? r.relation : null, r.statusName].filter(Boolean).join(', ') || 'related'})`}</Text>
            </Inline>
          ))}
        </Inline>
      ) : null}
    </Stack>
  );
};

/**
 * One claim row: coloured status Lozenge, sentence, ticket link, safer wording,
 * plus "Not a claim" (dismiss) and "Link ticket" (manual issue key) controls.
 * Controls are only shown where the writer may need to act: at-risk / cut claims,
 * and shipped claims that were linked manually (so a wrong manual link can be fixed).
 * Read-only viewers (canEdit false) never see the controls.
 */
const ClaimRow = ({ claim, siteUrl, onDismiss, onLink, busy, canEdit }) => {
  const [linking, setLinking] = useState(false);
  const [key, setKey] = useState(claim.match && claim.match.manual ? claim.match.key : '');
  const [linkError, setLinkError] = useState(null);
  const isManual = Boolean(claim.match && claim.match.manual);
  const isShipped = claim.status === 'shipped';
  // Shipped claims need no action, unless the writer linked them by hand and may want to correct it.
  const showDismiss = canEdit && !isShipped;
  const showLink = canEdit && (!isShipped || isManual);

  const saveLink = async () => {
    setLinkError(null);
    try {
      await onLink(claim.hash, key);
      setLinking(false);
    } catch (err) {
      setLinkError(err.message || String(err));
    }
  };

  return (
    <Box xcss={rowStyle}>
      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={STATUS_APPEARANCE[claim.status]} isBold>
            {LABELS[claim.status]}
          </Lozenge>
          {claim.headline ? <Lozenge appearance="new">Headline</Lozenge> : null}
          {claim.match && claim.match.manual ? <Lozenge>Linked manually</Lozenge> : null}
        </Inline>
        <Text>“{claim.text}”</Text>
        {claim.match ? (
          <Inline space="space.050" alignBlock="center" shouldWrap>
            <Link href={issueUrl(siteUrl, claim.match.key)} openNewTab>
              {claim.match.key}
            </Link>
            <Text>{matchDetails(claim.match)}</Text>
          </Inline>
        ) : (
          <Text>
            <Em>No matching ticket (counts as at risk).</Em>
          </Text>
        )}
        {/* Owner / team / related work from Teamwork Graph (at-risk and cut claims only). */}
        {!isShipped && claim.match ? <GraphInfo graph={claim.graph} siteUrl={siteUrl} /> : null}
        {claim.saferWording ? (
          <Text>
            <Strong>Safer:</Strong> <Em>{claim.saferWording}</Em>
          </Text>
        ) : null}
        {linking && canEdit ? (
          <Inline space="space.050" alignBlock="center">
            <Textfield
              name={`link-${claim.hash}`}
              placeholder="e.g. LAUNCH-3 (empty to unlink)"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <Button spacing="compact" appearance="primary" onClick={saveLink} isDisabled={busy}>
              Save
            </Button>
            <Button spacing="compact" appearance="subtle" onClick={() => setLinking(false)}>
              Cancel
            </Button>
          </Inline>
        ) : showDismiss || showLink ? (
          <Inline space="space.050">
            {showDismiss ? (
              <Button spacing="compact" appearance="subtle" onClick={() => onDismiss(claim.hash)} isDisabled={busy}>
                Not a claim
              </Button>
            ) : null}
            {showLink ? (
              <Button spacing="compact" appearance="subtle" onClick={() => setLinking(true)} isDisabled={busy}>
                Link ticket
              </Button>
            ) : null}
          </Inline>
        ) : null}
        {linkError ? <ErrorMessage>{linkError}</ErrorMessage> : null}
      </Stack>
    </Box>
  );
};

const App = () => {
  const [analysis, setAnalysis] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState(null);
  const [signing, setSigning] = useState(false);
  // Result of the last sign-off from this popup (gate + whether a banner was posted).
  const [signResult, setSignResult] = useState(null);
  // Site base URL (e.g. https://acme.atlassian.net) for Jira issue links.
  const [siteUrl, setSiteUrl] = useState('');
  // True while a dismiss / link request is running (disables row buttons).
  const [busy, setBusy] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);

  // Load the analysis and any existing sign-off when the byline popup opens.
  // getSnapshot returns { snapshot, canEdit }; canEdit is taken from analyse.
  useEffect(() => {
    Promise.all([invoke('analyse'), invoke('getSnapshot')])
      .then(([a, s]) => {
        setAnalysis(a);
        setSnapshot(s ? s.snapshot : null);
      })
      .catch((err) => setError(err.message || String(err)));
    // siteUrl is optional: links fall back to a relative /browse/KEY.
    view
      .getContext()
      .then((ctx) => setSiteUrl(ctx?.siteUrl || ''))
      .catch(() => setSiteUrl(''));
  }, []);

  /** Re-run the analysis after an override so score, gate and rows update. */
  const refresh = async () => setAnalysis(await invoke('analyse'));

  // Run an override call, then refresh. Errors propagate so callers can show them.
  const withRefresh = async (fn) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const onDismiss = (claimHash) =>
    withRefresh(() => invoke('dismissClaim', { claimHash })).catch((err) => setError(err.message || String(err)));
  const onUndismiss = (claimHash) =>
    withRefresh(() => invoke('undismissClaim', { claimHash })).catch((err) => setError(err.message || String(err)));
  // Errors are re-thrown so the row can show "invalid / unknown key" inline.
  const onLink = (claimHash, key) => withRefresh(() => invoke('linkTicket', { claimHash, key }));

  const onSignOff = async () => {
    setSigning(true);
    setError(null);
    try {
      const result = await invoke('signOff');
      setSnapshot(result.snapshot);
      setSignResult(result);
      // Sign-off re-analyses the page, so refresh the gate with the newest result.
      if (result.gate) setAnalysis((prev) => (prev ? { ...prev, gate: result.gate } : prev));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setSigning(false);
    }
  };

  if (error) {
    return (
      <SectionMessage appearance="error" title="Launchslip could not check this page">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (!analysis) return <Spinner label="Checking claims against Jira" />;

  const { readiness, claims, gate } = analysis;
  const dismissed = analysis.dismissed || [];
  // Only page editors may sign off or change claims (fail closed if missing).
  const canEdit = analysis.canEdit === true;
  return (
    <Stack space="space.150">
      <PublishGate gate={gate} />
      <Inline space="space.100" alignBlock="baseline">
        <Heading as="h4">Launchslip</Heading>
        <Text>
          <Em>If it didn't ship, don't say it.</Em>
        </Text>
      </Inline>

      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>Readiness</Text>
          <Lozenge appearance={readinessAppearance(readiness)} isBold>
            {`${readiness.percent}% · ${readiness.passes ? 'PASS' : 'FAIL'}`}
          </Lozenge>
          <Text>{`${readiness.counts.shipped} shipped · ${readiness.counts.at_risk} at risk · ${readiness.counts.cut} cut`}</Text>
        </Inline>
        {/* ProgressBar has no "danger" appearance; default (blue) when not passing. */}
        <ProgressBar
          ariaLabel={`Launch readiness ${readiness.percent}%`}
          value={Math.max(0, Math.min(1, readiness.score))}
          appearance={readiness.passes ? 'success' : 'default'}
        />
      </Stack>

      {claims.length === 0 ? (
        <SectionMessage appearance="information">
          <Text>No feature claims found on this page.</Text>
        </SectionMessage>
      ) : (
        <Stack space="space.100">
          {claims.map((claim) => (
            <ClaimRow
              key={claim.hash || claim.id}
              claim={claim}
              siteUrl={siteUrl}
              onDismiss={onDismiss}
              onLink={onLink}
              busy={busy}
              canEdit={canEdit}
            />
          ))}
        </Stack>
      )}

      {dismissed.length > 0 ? (
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Text>{`Dismissed (${dismissed.length})`}</Text>
            <Button spacing="compact" appearance="subtle" onClick={() => setShowDismissed(!showDismissed)}>
              {showDismissed ? 'Hide' : 'Show'}
            </Button>
          </Inline>
          {showDismissed
            ? dismissed.map((d) => (
                <Inline key={d.hash} space="space.100" alignBlock="center">
                  <Text>
                    <Strike>{d.text}</Strike>
                  </Text>
                  {canEdit ? (
                    <Button spacing="compact" appearance="subtle" onClick={() => onUndismiss(d.hash)} isDisabled={busy}>
                      Undo
                    </Button>
                  ) : null}
                </Inline>
              ))
            : null}
        </Stack>
      ) : null}

      {snapshot ? (
        <SectionMessage appearance="success" title="Signed off">
          <Text>{`Signed off ${new Date(snapshot.signedOffAt).toLocaleString()}. Launchslip will alert this page if a linked ticket slips.`}</Text>
        </SectionMessage>
      ) : (
        <Text>Not signed off yet.</Text>
      )}

      {signResult && signResult.gate && signResult.gate.verdict === 'blocked' ? (
        <SectionMessage appearance="warning" title="Signed off, but not ready to publish">
          <Text>
            {signResult.bannerPosted
              ? 'A "Not ready to publish" comment was added to this page listing the blocking claims.'
              : 'A "Not ready to publish" comment was already added to this page in the last 2 minutes.'}
          </Text>
        </SectionMessage>
      ) : null}

      {canEdit ? (
        <Inline>
          <Button appearance="primary" spacing="compact" onClick={onSignOff} isDisabled={signing}>
            {signing ? 'Signing off…' : snapshot ? 'Sign off again' : 'Sign off'}
          </Button>
        </Inline>
      ) : (
        <Text>
          <Em>Only page editors can sign off or change claims.</Em>
        </Text>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
