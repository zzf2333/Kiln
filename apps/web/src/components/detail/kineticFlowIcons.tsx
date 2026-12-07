export function CheckMarkSvg() {
  return (
    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
      <path
        d="M2.5 6.2 5 8.7 9.6 3.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ReturnMarkSvg() {
  return (
    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
      <path
        d="M4 3 1.8 5.2 4 7.4M2 5.2h5.5a2.3 2.3 0 0 1 0 4.6H5.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function OrbitRingSvg() {
  return (
    <svg className="k-orbit-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        r="10.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeDasharray="20 44"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function EqBars() {
  return (
    <span className="k-eq" aria-hidden="true">
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
    </span>
  );
}
