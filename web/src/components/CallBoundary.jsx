import React from 'react';
import { Icon, Avatar } from './UI.jsx';

/* ============================================================================
   CALL BOUNDARY
   ----------------------------------------------------------------------------
   The call stage is a portal over the whole screen, so a render error inside it
   does not look like a broken panel - it looks like the app died. React unmounts
   the entire tree on an uncaught render error, the body goes empty, and all the
   user sees is a black screen with no way to hang up. That is exactly what
   v1.1.33 did: a hook added after the early `incoming` return made the hook
   count change on accept, React threw error #310, and the call went black.

   This boundary keeps a call failure inside the call. It paints the same dark
   surface the stage uses, says plainly that the call failed, and gives the one
   button that matters: end the call. The rest of AZOLVE is untouched because
   the boundary sits below the app shell.
   ========================================================================== */

export default class CallBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[azolve] call stage crashed:', error, info?.componentStack);
    /* Tell the shell the call is over so the foreground service and the
       ongoing-call notification do not outlive the stage. */
    try {
      if (typeof window !== 'undefined' && window.__azolveCallAction) {
        window.__azolveCallAction('end');
      }
    } catch { /* the stage is already gone */ }
  }

  componentDidUpdate(prev) {
    /* A new call is a new chance: clear the error when the call id changes. */
    if (this.state.error && prev.callKey !== this.props.callKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const peer = this.props.peer || {};
    const detail = String(error?.message || error || 'Unknown error');

    return (
      <div className="ux-call ux-call-failed" role="alertdialog" aria-label="Call failed">
        <div className="ux-call-media">
          <div className="ux-call-audio">
            <div className="orb" aria-hidden />
            <div className="who">
              <Avatar user={peer} size={112} ring />
              <b>{peer.displayName || 'This call'}</b>
              <small>The call screen stopped responding.</small>
            </div>
          </div>
        </div>
        <div className="ux-call-shade" aria-hidden />
        <div className="ux-call-fail-note">
          <Icon name="warning" size={16} />
          <span>
            <b>Call failed</b>
            <em>{detail}</em>
          </span>
        </div>
        <div className="ux-call-dock">
          <button
            className="ux-call-btn end"
            onClick={() => { try { this.props.onClose?.(); } catch { /* nothing left */ } }}
            aria-label="Close call"
          >
            <Icon name="phone" size={22} style={{ transform: 'rotate(135deg)' }} />
          </button>
        </div>
      </div>
    );
  }
}
