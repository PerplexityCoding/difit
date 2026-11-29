import type { DiffFile } from '../../types/diff';

import { SparkleAnimation } from './SparkleAnimation';

interface ReviewProgressProps {
  files: DiffFile[];
  viewedFiles: Set<string>;
  showSparkles: boolean;
}

interface ProgressCounts {
  remaining: number;
  total: number;
}

export function getReviewProgress(
  files: DiffFile[],
  viewedFiles: Set<string>,
): { files: ProgressCounts; lines: ProgressCounts } {
  let remainingFiles = 0;
  let remainingLines = 0;
  let totalLines = 0;
  for (const file of files) {
    const lines = file.additions + file.deletions;
    totalLines += lines;
    if (!viewedFiles.has(file.path)) {
      remainingFiles += 1;
      remainingLines += lines;
    }
  }
  return {
    files: { remaining: remainingFiles, total: files.length },
    lines: { remaining: remainingLines, total: totalLines },
  };
}

/** Fraction reviewed, in [0, 1]. An empty total counts as fully reviewed. */
function getDoneRatio({ remaining, total }: ProgressCounts): number {
  return total === 0 ? 1 : (total - remaining) / total;
}

function getProgressColor(doneRatio: number): string {
  if (doneRatio < 0.5) return 'var(--color-github-danger)';
  if (doneRatio < 0.8) return 'var(--color-github-warning)';
  return 'var(--color-github-accent)';
}

function ProgressBar({ doneRatio, label }: { doneRatio: number; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(doneRatio * 100)}
      className="relative h-2 bg-github-bg-tertiary rounded-full overflow-hidden"
      style={{ width: '90px', border: '1px solid var(--color-github-border)' }}
    >
      <div
        className="absolute top-0 left-0 h-full transition-all duration-300 ease-out"
        style={{ width: `${doneRatio * 100}%`, backgroundColor: getProgressColor(doneRatio) }}
      />
    </div>
  );
}

const formatCount = (value: number) => value.toLocaleString('en-US');

export function ReviewProgress({ files, viewedFiles, showSparkles }: ReviewProgressProps) {
  const progress = getReviewProgress(files, viewedFiles);
  const allFilesViewed = progress.files.remaining === 0;

  return (
    <>
      <div className="flex flex-col gap-1 items-center">
        <div className="text-xs relative">
          {allFilesViewed
            ? 'All diffs difit-ed!'
            : `${formatCount(progress.files.remaining)} / ${formatCount(progress.files.total)} files left`}
          <SparkleAnimation isActive={showSparkles} />
        </div>
        <ProgressBar doneRatio={getDoneRatio(progress.files)} label="Files reviewed" />
      </div>
      <div className="flex flex-col gap-1 items-center">
        <div className="text-xs">
          {`${formatCount(progress.lines.remaining)} / ${formatCount(progress.lines.total)} lines left`}
        </div>
        <ProgressBar doneRatio={getDoneRatio(progress.lines)} label="Lines reviewed" />
      </div>
    </>
  );
}
