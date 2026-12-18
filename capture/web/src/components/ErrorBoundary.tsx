import { Alert, Button, Code, Container, Group, Text } from '@mantine/core';
import { Component, type ReactNode } from 'react';

/** Catches a crash in any page so the app shows what went wrong instead of going blank. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) { return { error }; }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error('UI crashed', error, info.componentStack); // eslint-disable-line no-console
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Something went wrong on this page">
          <Text size="sm" mb="sm">The page hit an error and stopped. Reloading usually fixes it; if it keeps happening, send this message to support.</Text>
          <Code block mb="sm">{this.state.error.message}</Code>
          <Group>
            <Button size="xs" onClick={() => window.location.reload()}>Reload</Button>
            <Button size="xs" variant="default" onClick={() => this.setState({ error: null })}>Try again</Button>
          </Group>
        </Alert>
      </Container>
    );
  }
}
