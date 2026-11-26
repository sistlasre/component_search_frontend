import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { Container, Row, Col, Card, Badge, Form, Button, Spinner, Alert } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faFilter, faSort, faTimes, faChevronLeft, faChevronRight, faChevronDown, faChevronUp } from '@fortawesome/free-solid-svg-icons';
import SEO from './SEO';
import SearchBar from './SearchBar';
import { apiService } from '../services/userManagementService';
import { CATALOG_API_BASE_URL } from '../services/apiConfig';

const SearchResults = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  // Get URL parameters
  const query = searchParams.get('q') || '';
  const categoryFilter = searchParams.get('category') || '';
  const subcategoryFilter = searchParams.get('subcategory') || '';
  const manufacturerFilter = searchParams.get('manufacturer') || '';
  const currentPage = Number(searchParams.get('page')) || 1;
  const pageSize = Number(searchParams.get('size')) || 50;

  // State for API data
  const [results, setResults] = useState([]);
  const [facets, setFacets] = useState({});
  const [total, setTotal] = useState(0);
  const [imageUrls, setImageUrls] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // Map of part_number -> quantity/status string (e.g. "125 can ship today").
  // Populated asynchronously after results load; parts without stock are
  // simply omitted from the map.
  const [quantityMap, setQuantityMap] = useState({});

  // Parse filters from URL (these are the applied filters)
  const selectedFilters = {};
  searchParams.forEach((value, key) => {
    if (key !== 'category' && key !== 'subcategory' && key !== 'q' && key !== 'page' && key !== 'size') {
      selectedFilters[key] = value.split('||');
    }
  });

  // State for expanded filter sections
  const [expandedFacets, setExpandedFacets] = useState({});

  // State for showing/hiding the filter sidebar on mobile. Defaults to
  // collapsed so filters don't push the results down on small screens.
  const [showFiltersMobile, setShowFiltersMobile] = useState(false);

  // Priority order for filters: these keys (normalized) should show up first
  // if they are present in the returned facets. Anything not in this list
  // retains its original order after these.
  const FACET_PRIORITY = ['category', 'subcategory', 'manufacturer', 'packagecase'];
  const normalizeFacetKey = (k) => String(k).toLowerCase().replace(/[\s_-]/g, '');

  // Build API URL with all parameters from URL
  const buildApiUrl = useCallback(() => {
    const baseUrl = `${CATALOG_API_BASE_URL}/search`;
    const params = new URLSearchParams();

    // Either category OR q is required
    if (!categoryFilter && !query && !manufacturerFilter) {
      return null;
    }

    if (categoryFilter) {
      params.append('category', categoryFilter);
    }

    // Subcategory is optional
    if (subcategoryFilter) {
      params.append('subcategory', subcategoryFilter);
    }

    // Add all other URL parameters (facet filters) - they're already properly formatted
    searchParams.forEach((value, key) => {
      if (key !== 'category' && key !== 'subcategory' && key !== 'q' && key !== 'page' && key !== 'size') {
        params.append(key, value);
      }
    });

    // Add search query if present
    if (query) {
      params.append('q', query);
    }

    // Add pagination parameters
    params.append('size', pageSize.toString());
    const offset = (currentPage - 1) * pageSize;
    params.append('from', offset.toString());

    return `${baseUrl}?${params.toString()}`;
  }, [categoryFilter, subcategoryFilter, manufacturerFilter, searchParams, query, currentPage, pageSize]);

  // Fetch data from API
  useEffect(() => {
    const fetchData = async () => {
      const url = buildApiUrl();

      if (!url) {
        setError('Either a search term or category is required');
        setResults([]);
        setFacets({});
        setTotal(0);
        return;
      }

      setLoading(true);
      setError(null);

      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`API error: ${response.status}`);
        }

        const data = await response.json();

        // Set results and facets from API response
        setResults(data.results || []);
        setFacets(data.facets || {});
        setTotal(data.total || 0);
        setImageUrls(data.imageUrls || {});
        // Reset any stale quantity data from a prior search; the effect below
        // will refetch against the new results list.
        setQuantityMap({});

      } catch (err) {
        setError(err.message);
        setResults([]);
        setFacets({});
        setTotal(0);
        setQuantityMap({});
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [buildApiUrl]); // Refetch when buildApiUrl changes (which depends on filters)

  // If the only active filter is `q` and there is exactly one result whose
  // part number matches the query, redirect straight to the part page.
  useEffect(() => {
    if (loading || results.length !== 1) return;
    if (categoryFilter || subcategoryFilter || manufacturerFilter) return;
    if (Object.keys(selectedFilters).length > 0) return;
    if (!query) return;

    const part = results[0];
    const partNumber = part.part_number || part.partNumber;
    // partNumber.toLowerCase() === query.toLowerCase()
    if (partNumber) {
      navigate(
        `/part/${encodeURIComponent(part.id || partNumber)}?pi=${btoa(part.id || partNumber)}`,
        { replace: true }
      );
    }
  }, [loading, results, query, categoryFilter, subcategoryFilter, manufacturerFilter, selectedFilters, navigate]);

  // Once we have a fresh set of results, ask the backend for the
  // quantity + status string to show on each card. Done as a separate
  // request so the main grid can render without waiting for inventory.
  useEffect(() => {
    if (!results || results.length === 0) {
      return undefined;
    }
    const partNumbers = Array.from(
      new Set(
        results
          .map((p) => p.part_number || p.partNumber)
          .filter(Boolean)
      )
    );
    if (partNumbers.length === 0) {
      return undefined;
    }

    let cancelled = false;
    (async () => {
      try {
        const response = await apiService.getPartQuantities(partNumbers);
        if (cancelled) return;
        setQuantityMap(response.data?.quantities || {});
      } catch (err) {
        // Non-fatal: cards just won't show the stock string.
        console.warn('Failed to load inventory quantities:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [results]);

  // Update URL when filters change (without page refresh)
  const updateUrlParams = useCallback((newFilters, resetPage = true) => {
    const params = new URLSearchParams();

    // Always keep category and subcategory
    if (categoryFilter) params.append('category', categoryFilter);
    if (subcategoryFilter) params.append('subcategory', subcategoryFilter);
    if (query) params.append('q', query);

    // Add selected filters as comma-separated values
    Object.entries(newFilters).forEach(([facetKey, values]) => {
      if (values && values.length > 0) {
        params.append(facetKey, values.join('||'));
      }
    });

    // Keep pagination or reset to page 1
    if (!resetPage && currentPage > 1) {
      params.append('page', currentPage.toString());
    }
    if (pageSize !== 20) {
      params.append('size', pageSize.toString());
    }

    // Update URL without refreshing the page
    setSearchParams(params, { replace: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [categoryFilter, subcategoryFilter, query, currentPage, pageSize, setSearchParams]);

  // Handle filter toggle for any facet (applies immediately)
  const handleFilterToggle = (facetKey, value) => {
    const newFilters = { ...selectedFilters };

    if (!newFilters[facetKey]) {
      newFilters[facetKey] = [];
    }

    const index = newFilters[facetKey].indexOf(value);
    if (index > -1) {
      // Remove filter
      newFilters[facetKey].splice(index, 1);
      if (newFilters[facetKey].length === 0) {
        delete newFilters[facetKey];
      }
    } else {
      // Add filter
      newFilters[facetKey].push(value);
    }

    updateUrlParams(newFilters);
  };

  // Clear all filters
  const clearFilters = () => {
    updateUrlParams({});
  };

  // Check if a filter value is selected
  const isFilterSelected = (facetKey, value) => {
    return selectedFilters[facetKey] && selectedFilters[facetKey].includes(value);
  };

  // Remove a specific filter value
  const removeFilter = (facetKey, value) => {
    const newFilters = { ...selectedFilters };
    if (newFilters[facetKey]) {
      newFilters[facetKey] = newFilters[facetKey].filter(v => v !== value);
      if (newFilters[facetKey].length === 0) {
        delete newFilters[facetKey];
      }
    }
    updateUrlParams(newFilters);
  };

  // Convert filter key to human-readable format
  const formatFilterLabel = (key) => {
    // First check if we have a label from the facets
    if (facets[key]?.label) {
      return facets[key].label;
    }

    // Otherwise, format the key itself
    return key
      .replace(/_/g, ' ')  // Replace underscores with spaces
      .replace(/([A-Z])/g, ' $1')  // Add space before capital letters (for camelCase)
      .replace(/\b\w/g, (char) => char.toUpperCase())  // Capitalize first letter of each word
      .trim();
  };

  // Toggle expanded state for a facet
  const toggleFacetExpanded = (facetKey) => {
    setExpandedFacets(prev => ({
      ...prev,
      [facetKey]: !prev[facetKey]
    }));
  };

  // Navigate to a specific page
  const goToPage = (page) => {
    const params = new URLSearchParams(searchParams);
    if (page > 1) {
      params.set('page', page.toString());
    } else {
      params.delete('page');
    }
    setSearchParams(params, { replace: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Calculate total pages
  const totalPages = Math.ceil(total / pageSize);

  // Show prompt if no category AND no query
  if (!categoryFilter && !query && !manufacturerFilter) {
    return (
      <Container className="py-4">
        <div className="text-center py-5">
          <h3>Search for Components</h3>
          <p className="text-muted mb-4">Enter a search term or browse by category to find parts</p>
          <SearchBar />
          <Button variant="primary" as={Link} to="/" className="mt-3">
            Browse Categories
          </Button>
        </div>
      </Container>
    );
  }

  return (
    <>
      <SEO 
        title={`Search Results${query ? ` for "${query}"` : ''}`}
        description={`Find electronic components and parts. ${total} results found.`}
        keywords="electronic components search, parts finder, component database"
      />

      <Container className="py-4">
        {/* Results Header */}
        <div className="mb-3">
          <div className="d-flex justify-content-between align-items-center mb-3">
            <h5 className="mb-0">
              {categoryFilter && `${categoryFilter}`}
              {subcategoryFilter && ` > ${subcategoryFilter}`}
              {query && ` - "${query}"`}
              <span className="text-muted ms-2">({total} results)</span>
            </h5>
          </div>

          {/* Applied Filters Display */}
          {Object.keys(selectedFilters).length > 0 && (
            <div className="d-flex flex-wrap gap-2 align-items-center">
              <span className="text-muted me-2">Applied Filters:</span>
              {Object.entries(selectedFilters).map(([facetKey, values]) => (
                values.map(value => {
                  const facetLabel = formatFilterLabel(facetKey);
                  return (
                    <Badge 
                      key={`${facetKey}-${value}`}
                      bg="secondary" 
                      className="d-flex align-items-center gap-2 py-2 px-3"
                      style={{ fontSize: '0.875rem' }}
                    >
                      <span>{facetLabel}: {value}</span>
                      <FontAwesomeIcon 
                        icon={faTimes} 
                        size="sm"
                        style={{ cursor: 'pointer' }}
                        onClick={() => removeFilter(facetKey, value)}
                      />
                    </Badge>
                  );
                })
              ))}
              {Object.keys(selectedFilters).length > 0 && (
                <Button 
                  variant="link" 
                  size="sm" 
                  onClick={clearFilters}
                  className="text-danger p-0 ms-2"
                >
                  Clear All
                </Button>
              )}
            </div>
          )}
        </div>

        <Row>
          {/* Filters Sidebar */}
          <Col lg={3} className="mb-4">
            {/* Mobile-only toggle button. Hidden on lg and up where the
                sidebar is always visible. */}
            <Button
              variant="outline-primary"
              className="d-lg-none w-100 mb-2 d-flex justify-content-between align-items-center"
              onClick={() => setShowFiltersMobile((prev) => !prev)}
              aria-expanded={showFiltersMobile}
            >
              <span>
                <FontAwesomeIcon icon={faFilter} className="me-2" />
                {showFiltersMobile ? 'Hide Filters' : 'Show Filters'}
                {Object.keys(selectedFilters).length > 0 && (
                  <Badge bg="primary" className="ms-2">
                    {Object.values(selectedFilters).reduce((acc, v) => acc + v.length, 0)}
                  </Badge>
                )}
              </span>
              <FontAwesomeIcon icon={showFiltersMobile ? faChevronUp : faChevronDown} />
            </Button>
            <div className={showFiltersMobile ? '' : 'd-none d-lg-block'}>
            <Card>
              <Card.Header>
                <div className="d-flex justify-content-between align-items-center">
                  <span>
                    <FontAwesomeIcon icon={faFilter} className="me-2" />
                    Filters
                  </span>
                  <Button variant="link" size="sm" onClick={clearFilters} className="p-0">
                    Clear All
                  </Button>
                </div>
              </Card.Header>
              <Card.Body>
                {/* Current Category and Subcategory - Only show if we have a category */}
                {categoryFilter && (
                  <div className="mb-4">
                    <h6 className="mb-2">Current Selection</h6>
                    <div className="text-muted small">
                      <div>Category: <strong>{categoryFilter}</strong></div>
                      {subcategoryFilter && (
                        <div>Subcategory: <strong>{subcategoryFilter}</strong></div>
                      )}
                    </div>
                  </div>
                )}

                {/* Dynamic Facets from API - Only show facets that have values.
                    Sort so that Category, Subcategory, Manufacturer, and
                    Package Case (when present) appear first. All other facets
                    keep their original relative order. */}
                {Object.entries(facets)
                  .filter(([_, facetData]) => facetData.values && facetData.values.length > 0)
                  .sort(([keyA], [keyB]) => {
                    const a = FACET_PRIORITY.indexOf(normalizeFacetKey(keyA));
                    const b = FACET_PRIORITY.indexOf(normalizeFacetKey(keyB));
                    const rankA = a === -1 ? Number.MAX_SAFE_INTEGER : a;
                    const rankB = b === -1 ? Number.MAX_SAFE_INTEGER : b;
                    return rankA - rankB;
                  })
                  .map(([facetKey, facetData]) => {
                    const isExpanded = expandedFacets[facetKey];
                    const itemsToShow = isExpanded ? facetData.values : facetData.values.slice(0, 10);

                    return (
                      <div key={facetKey} className="mb-4">
                        <h6 className="mb-2">{formatFilterLabel(facetKey)}</h6>
                        {itemsToShow.map(item => (
                          <Form.Check
                            key={item.value}
                            type="checkbox"
                            label={`${item.value} (${item.count})`}
                            checked={isFilterSelected(facetKey, item.value)}
                            onChange={() => handleFilterToggle(facetKey, item.value)}
                            disabled={loading}
                            className="mb-1"
                          />
                        ))}
                        {facetData.values.length > 10 && (
                          <Button
                            variant="link"
                            size="sm"
                            className="p-0 text-muted"
                            onClick={() => toggleFacetExpanded(facetKey)}
                          >
                            {isExpanded ? (
                              <>Show less</>  
                            ) : (
                              <>+ {facetData.values.length - 10} more</>
                            )}
                          </Button>
                        )}
                      </div>
                    );
                  })
                }

                {/* Show message if no filters available */}
                {Object.keys(facets).length === 0 && !loading && (
                  <div className="text-muted text-center py-3">
                    <small>No filters available</small>
                  </div>
                )}
              </Card.Body>
            </Card>
            </div>
          </Col>

          {/* Results Grid */}
            {/* Results Grid */}
            <Col lg={9}>
              {/* Top Pagination Controls */}
              {!loading && !error && results.length > 0 && totalPages > 1 && (
                <div className="d-flex justify-content-center align-items-center mb-3">
                  <Button
                    variant="outline-primary"
                    size="sm"
                    onClick={() => goToPage(currentPage - 1)}
                    disabled={currentPage <= 1}
                    className="me-2"
                  >
                    <FontAwesomeIcon icon={faChevronLeft} className="me-1" />
                    Previous
                  </Button>

                  <span className="mx-3">
                    Page {currentPage} of {totalPages}
                  </span>

                  <Button
                    variant="outline-primary"
                    size="sm"
                    onClick={() => goToPage(currentPage + 1)}
                    disabled={currentPage >= totalPages}
                    className="ms-2"
                  >
                    Next
                    <FontAwesomeIcon icon={faChevronRight} className="ms-1" />
                  </Button>
                </div>
              )}

              {loading ? (
                <Card>
                  <Card.Body className="text-center py-5">
                    <Spinner animation="border" variant="primary" className="mb-3" />
                    <p className="text-muted">Loading results...</p>
                  </Card.Body>
                </Card>
              ) : error ? (
                <Alert variant="danger">
                  <strong>Error:</strong> {error}
                </Alert>
              ) : results.length > 0 ? (
                <Row>
                  {results.map((part) => {
                    // --- LOGIC FOR FILTERING SPECS ---
                    const specs = part.part_specs || {};

                    // Explicitly pull these fields for display
                    const manufacturer = part.manufacturer || 'Unknown';
                    const type = part.type || '';
                    const partNumber = part.part_number || part.partNumber;
                    const quantityStatus = partNumber ? quantityMap[partNumber] : null;

                    // Get category types that ARE NOT currently active filters
                    // AND are not already handled explicitly (manufacturer, type)
                    // AND are not pricing/stock/packaging related (packaging and
                    // supplier_device_package are intentionally hidden everywhere).
                    const activeFilterKeys = Object.keys(selectedFilters);
                    const dynamicSpecs = Object.entries(specs).filter(([key, value]) => {
                      const cleanKey = key.replace('.value', '');
                      const isFilter = activeFilterKeys.includes(cleanKey);
                      const isExplicitField = ['manufacturer', 'type'].includes(cleanKey);
                      const isRemovedField = [
                        'price',
                        'stock_status',
                        'stock',
                        'inventory',
                        'packaging',
                        'supplier_device_package',
                      ].includes(cleanKey);
                      return value && !isFilter && !isExplicitField && !isRemovedField && key.endsWith('.value');
                    });

                    return (
                      <Col key={part.id} xs={12} sm={6} md={4} className="mb-4">
                        <Card className="product-card h-100">
                          <Link to={`/part/${encodeURIComponent(part.id || part.part_number)}?pi=${btoa(part.id || part.part_number)}`} className="text-decoration-none text-dark">
                            <div className="product-image-container">
                              {imageUrls[part.part_number] ? (
                                <img src={imageUrls[part.part_number]} alt="Product Image" loading="lazy" />
                              ) : (
                                <img src="/image_not_found.png" alt="Product Image" loading="lazy" />
                              )}
                            </div>
                            <Card.Body>
                              <h6 className="text-primary-tint mb-1 part-number">{part.part_number || part.partNumber}</h6>

                              {/* Inventory quantity + status (e.g. "125 can ship today") */}
                              {quantityStatus && (
                                <div className="small mb-1 text-success fw-bold">
                                  {quantityStatus}
                                </div>
                              )}

                              {/* 1. Manufacturer */}
                              <div className="small mb-0">
                                <strong>Manufacturer:</strong> {manufacturer}
                              </div>

                              {/* 2. Type */}
                              {type && (
                                <div className="small mb-0">
                                  <strong>Type:</strong> {type}
                                </div>
                              )}

                              {/* 4. Other category details (only if not a filter) */}
                              {dynamicSpecs.length > 0 && (
                                <div className="mt-2 pt-2 border-top">
                                  {dynamicSpecs.map(([key, value]) => (
                                    <div key={key} className="small text-muted mb-1">
                                      <strong>{formatFilterLabel(key.replace('.value', ''))}:</strong> {value}
                                    </div>
                                  ))}
                                </div>
                              )}

                              {/* Pricing and Stock footer removed */}
                            </Card.Body>
                          </Link>
                        </Card>
                      </Col>
                    );
                  })}
                </Row>
              ) : (
                <Card>
                  <Card.Body className="text-center py-5">
                    <h5>No results found</h5>
                    <p className="text-muted">Try adjusting your search or filters</p>
                    {Object.keys(selectedFilters).length > 0 && (
                      <Button variant="primary" onClick={clearFilters}>Clear All Filters</Button>
                    )}
                  </Card.Body>
                </Card>
              )}

              {/* Bottom Pagination Controls */}
              {!loading && !error && results.length > 0 && totalPages > 1 && (
                <div className="d-flex justify-content-center align-items-center mt-4">
                  <Button
                    variant="outline-primary"
                    size="sm"
                    onClick={() => goToPage(currentPage - 1)}
                    disabled={currentPage <= 1}
                    className="me-2"
                  >
                    <FontAwesomeIcon icon={faChevronLeft} className="me-1" />
                    Previous
                  </Button>

                  <span className="mx-3">
                    Page {currentPage} of {totalPages}
                  </span>

                  <Button
                    variant="outline-primary"
                    size="sm"
                    onClick={() => goToPage(currentPage + 1)}
                    disabled={currentPage >= totalPages}
                    className="ms-2"
                  >
                    Next
                    <FontAwesomeIcon icon={faChevronRight} className="ms-1" />
                  </Button>
                </div>
              )}
            </Col>
        </Row>
      </Container>
    </>
  );
};

export default SearchResults;
