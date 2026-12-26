import React from "react";

export function CardSkeleton({ rows = 4 }) {
  return (
    <div className="skel-wrap" aria-busy="true" aria-label="Loading">
      <div className="skel skel-lg" />
      <div className="skel skel-bar" />
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skel skel-card" />
      ))}
    </div>
  );
}
