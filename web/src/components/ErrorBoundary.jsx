import React from 'react';
import { Icon } from './UI.jsx';

/* ============================================================================
   ERROR BOUNDARY
   ----------------------------------------------------------------------------
   React unmounts the entire tree when a render throws, which shows the user a
   blank screen with no explanation and no way back. That is exactly how the
   Notifications tab behaved: one undefined function inside a panel took the
   whole app down.

   A boundary keeps the failure local. The rest of the app keeps working, the
   user is told which screen failed, and there is a button to retry or go back
   instead of a dead white page.
   ========================================================================== */

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, stack: '' };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    /* Keep the real message in the console for debugging; the UI gets plain
       words because a stack trace means nothing to the person using the app. */
    console.error('[azolve] screen crashed:', error, info?.componentStack);
    this.setState({ error, stack: info?.componentStack || '' });
  }

  componentDidUpdate(prev) {
    /* Recover automatically when the caller changes the key (e.g. the user
       navigates to a different settings section). */
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null, stack: '' });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const detail = String(error?.message || error || 'Unknown error');

    return (
      <div className="ux-screen">
        <div className="ux-scroll">
          <div className="ux-err">
            <span className="ux-err-ic"><Icon name="warning" size={26} /></span>
            <b>{this.props.title || 'This screen could not load'}</b>
            <p className="muted small">The rest of AZOLVE still works. Nothing was lost.</p>
            <p className="ux-err-detail">{detail}</p>
            <div className="ux-err-actions">
              <button
                type="button"
                className="ux-set-btn"
                onClick={() => this.setState({ error: null, stack: '' })}
              >
                Try again
              </button>
              {this.props.onBack && (
                <button type="button" className="ux-set-btn ghost" onClick={this.props.onBack}>
                  Go back
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }
}
