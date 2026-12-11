/**
 * Launchslip byline UI (Confluence content byline item, UI Kit).
 *
 * Shows the page's launch readiness, every feature claim with its Jira ticket,
 * safer wording for claims that are not shipped, and a "Sign off" button.
 * Only @forge/react components are used (UI Kit cannot render HTML tags).
 */
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Em,
  Strong
} from '@forge/react';
import { invoke } from '@forge/bridge';

// Emoji + label for each claim status (kept in sync with src/lib/scoring.js).
const LABELS = { shipped: '✅ Shipped', at_risk: '⚠️ At risk', cut: '❌ Cut' };

/** Map a readiness percentage to a Lozenge colour ("appearance"). */
function readinessAppearance(readiness) {
  if (readiness.passes) return 'success';
  if (readiness.counts.cut > 0) return 'removed';
  return 'moved';
}

/** One claim row: status, sentence, ticket link and safer wording. */
const ClaimRow = ({ claim }) => (
  <Box padding="space.100">
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Text>{LABELS[claim.status]}</Text>
        {claim.headline ? <Lozenge appearance="new">Headline</Lozenge> : null}
      </Inline>
      <Text>“{claim.text}”</Text>
      <Text>
        {claim.match
          ? `Ticket: ${claim.match.key} · ${claim.match.statusName} · confidence ${Math.round(claim.match.confidence * 100)}%${claim.match.overdue ? ' · overdue' : ''}`
          : 'No confidently matching ticket found (counts as at risk).'}
      </Text>
      {claim.saferWording ? (
        <Text>
          <Strong>Safer wording:</Strong> <Em>{claim.saferWording}</Em>
        </Text>
      ) : null}
    </Stack>
  </Box>
);

const App = () => {
  const [analysis, setAnalysis] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState(null);
  const [signing, setSigning] = useState(false);

  // Load the analysis and any existing sign-off when the byline popup opens.
  useEffect(() => {
    Promise.all([invoke('analyse'), invoke('getSnapshot')])
      .then(([a, s]) => {
        setAnalysis(a);
        setSnapshot(s);
      })
      .catch((err) => setError(err.message || String(err)));
  }, []);

  const onSignOff = async () => {
    setSigning(true);
    setError(null);
    try {
      const result = await invoke('signOff');
      setSnapshot(result.snapshot);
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

  const { readiness, claims } = analysis;
  return (
    <Stack space="space.200">
      <Heading as="h3">Launchslip</Heading>
      <Text>
        <Em>If it didn't ship, don't say it.</Em>
      </Text>

      <Inline space="space.100" alignBlock="center">
        <Text>Readiness</Text>
        <Lozenge appearance={readinessAppearance(readiness)} isBold>
          {`${readiness.percent}% · ${readiness.passes ? 'PASS' : 'FAIL'}`}
        </Lozenge>
        <Text>{`${readiness.counts.shipped} shipped · ${readiness.counts.at_risk} at risk · ${readiness.counts.cut} cut`}</Text>
      </Inline>

      {claims.length === 0 ? (
        <SectionMessage appearance="information">
          <Text>No feature claims found on this page.</Text>
        </SectionMessage>
      ) : (
        <Stack space="space.0">
          {claims.map((claim) => (
            <ClaimRow key={claim.id} claim={claim} />
          ))}
        </Stack>
      )}

      {snapshot ? (
        <SectionMessage appearance="success" title="Signed off">
          <Text>{`Signed off ${new Date(snapshot.signedOffAt).toLocaleString()}. Launchslip will alert this page if a linked ticket slips.`}</Text>
        </SectionMessage>
      ) : (
        <Text>Not signed off yet.</Text>
      )}

      <Inline>
        <Button appearance="primary" onClick={onSignOff} isDisabled={signing}>
          {signing ? 'Signing off…' : snapshot ? 'Sign off again' : 'Sign off'}
        </Button>
      </Inline>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
