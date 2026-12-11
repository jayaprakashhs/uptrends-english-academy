import React from 'react';
import { alumniCompanies, type AlumniCompany } from '../data/alumniCompanies';

interface LogoCardProps {
  company: AlumniCompany;
}

const LogoCard: React.FC<LogoCardProps> = ({ company }) => {
  const [failed, setFailed] = React.useState(false);
  const showFallback = failed || company.logoAvailable === false;

  if (company.illustration) {
    return (
      <article className="alumni-logo-card alumni-illustration-card" title={company.name}>
        {failed ? (
          <span className="alumni-logo-fallback" role="img" aria-label={company.name}>
            {company.name}
          </span>
        ) : (
          <>
            <img
              src={company.imageUrl}
              alt={company.altText || `${company.name} illustration`}
              width="220"
              height="96"
              loading="lazy"
              decoding="async"
              onError={() => setFailed(true)}
            />
            <span className="alumni-illustration-title">{company.name}</span>
          </>
        )}
      </article>
    );
  }

  return (
    <article className="alumni-logo-card" title={company.name}>
      {showFallback ? (
        <span className="alumni-logo-fallback" role="img" aria-label={company.name}>
          {company.name}
        </span>
      ) : (
        <>
          <img
            src={company.imageUrl}
            alt={company.altText || `${company.name} official logo`}
            width="220"
            height="96"
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
          />
          <span className="alumni-company-name">{company.name}</span>
        </>
      )}
    </article>
  );
};

export const AlumniCompaniesShowcase: React.FC = () => {
  const rowCount = 5;
  const baseRowSize = Math.floor(alumniCompanies.length / rowCount);
  const remainder = alumniCompanies.length % rowCount;
  const getRow = (rowIndex: number) => {
    const start = rowIndex * baseRowSize + Math.min(rowIndex, remainder);
    const end = start + baseRowSize + (rowIndex < remainder ? 1 : 0);
    return alumniCompanies.slice(start, end);
  };
  const firstRow = getRow(0);
  const secondRow = getRow(1);
  const thirdRow = getRow(2);
  const fourthRow = getRow(3);
  const fifthRow = getRow(4);

  const renderSequence = (companies: AlumniCompany[], row: number) =>
    companies.map((company) => <LogoCard key={`${row}-${company.id}`} company={company} />);

  const renderCycle = (companies: AlumniCompany[], row: number, duplicate = false) => (
    <div className="alumni-marquee-cycle" aria-hidden={duplicate || undefined}>
      <div className="alumni-marquee-sequence">{renderSequence(companies, row)}</div>
      <div className="alumni-marquee-sequence" aria-hidden="true">
        {renderSequence(companies, row + 10)}
      </div>
    </div>
  );

  return (
    <section className="alumni-showcase" aria-labelledby="alumni-showcase-heading">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <header className="alumni-showcase-header">
          <span className="alumni-showcase-kicker">Alumni Success</span>
          <h2 id="alumni-showcase-heading">Our Alumni Are Working At</h2>
          <p>
            Our alumni are building their careers across various industries and organizations.
            We are proud to see how far they have come.
          </p>
        </header>
      </div>

      <div className="alumni-marquee-rows" aria-label="Organizations where academy alumni work">
        <div className="alumni-marquee-row" data-direction="right">
          <div className="alumni-marquee-track alumni-marquee-right">
            {renderCycle(firstRow, 1)}
            {renderCycle(firstRow, 21, true)}
          </div>
        </div>
        <div className="alumni-marquee-row" data-direction="left">
          <div className="alumni-marquee-track alumni-marquee-left">
            {renderCycle(secondRow, 2)}
            {renderCycle(secondRow, 22, true)}
          </div>
        </div>
        <div className="alumni-marquee-row" data-direction="right">
          <div className="alumni-marquee-track alumni-marquee-right-slow">
            {renderCycle(thirdRow, 3)}
            {renderCycle(thirdRow, 23, true)}
          </div>
        </div>
        <div className="alumni-marquee-row" data-direction="left">
          <div className="alumni-marquee-track alumni-marquee-left-slow">
            {renderCycle(fourthRow, 4)}
            {renderCycle(fourthRow, 24, true)}
          </div>
        </div>
        <div className="alumni-marquee-row" data-direction="right">
          <div className="alumni-marquee-track alumni-marquee-right-faster">
            {renderCycle(fifthRow, 5)}
            {renderCycle(fifthRow, 25, true)}
          </div>
        </div>
      </div>
    </section>
  );
};
