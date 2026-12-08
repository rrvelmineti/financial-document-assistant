# Evaluation documents

Three U.S. federal government financial reports. Works of the U.S. federal government are not
subject to copyright in the United States (17 U.S.C. § 105), so they can be included here.

| File | Source | Pages | Passages |
| --- | --- | ---: | ---: |
| `fdic-2024-annual-report-financial-section.pdf` | FDIC 2024 Annual Report, Section IV: Financial Section. [fdic.gov](https://fdic.gov/financial-reports/2024-annual-report-section4.pdf) | 33 | 138 |
| `sec-fy2025-agency-financial-report.pdf` | U.S. Securities and Exchange Commission, FY 2025 Agency Financial Report. [sec.gov](https://www.sec.gov/files/sec-2025-agency-financial-report.pdf) | 132 | 428 |
| `treasury-fy2025-financial-report-us-government.pdf` | Department of the Treasury, FY 2025 Financial Report of the U.S. Government. [fiscal.treasury.gov](https://fiscal.treasury.gov/system/files/2026-03/FY-2025-Financial-Report-3-19-2025(Final).pdf) (listed on the [Financial Report page](https://fiscal.treasury.gov/reports-statements/financial-report/)) | 245 | 1,125 |

Files are unchanged from the published versions (renamed only). SHA-256:

```
dbf2d997556006412d01c780d2d85e54843dffedde67ebf0ffea8ddc32a8ae1f  fdic-2024-annual-report-financial-section.pdf
53360507222badb5d4888ade161473360de844f77388689d3d456d6ad46c6381  sec-fy2025-agency-financial-report.pdf
948c0aeac032d5bd6f6d1b1aef4aa80722a11924f506bfdc9b76a1423405bba6  treasury-fy2025-financial-report-us-government.pdf
```

`sources.json` holds the same titles and official links, keyed by SHA-256. Every answer links each citation
to its official source opened at the cited page (`#page=N`). The FDIC and Treasury files were re-downloaded and
hashed on 6 December 2026 and match; sec.gov refuses automated downloads, so the SEC link is the one the file
was taken from.

Page numbers in the app and in `evaluation/questions.json` are positions in the PDF (page 1 is the
first page of the file), not the page numbers printed on the pages. For example, the FDIC
balance sheet is PDF page 2 but is printed as page 72.
