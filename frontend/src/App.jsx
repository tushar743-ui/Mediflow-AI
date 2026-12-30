import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import axios from 'axios';
import ChatInterface from './components/ChatInterface';
import AdminDashboard from './components/AdminDashboard';
import ConsumerSelector from './components/ConsumerSelector';
import AdminLoginModal from './components/AdminLoginModal';
import GetStarted from './components/GetStarted';
import PaymentPage from './components/PaymentPage';
import PaymentSuccess from './components/PaymentSuccess';
import PaymentCancelled from './components/PaymentCancelled';
import InventoryPage from './components/InventoryPage';
import { useClerk, UserButton, useUser, useAuth } from '@clerk/clerk-react';
import './App.css';
import { API_BASE_URL } from './apiBaseUrl';

function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const { signOut } = useClerk();
  const { user, isLoaded, isSignedIn } = useUser(); // Get Clerk user info

  const { getToken } = useAuth();
  useLayoutEffect(() => {
    if (!isSignedIn) return;
    const apiOrigin = new URL(API_BASE_URL, window.location.origin).origin;
    const targetsApi = config => {
      const target = new URL(config.url, window.location.origin);
      return target.origin === apiOrigin && target.pathname.startsWith('/api/');
    };
    const interceptor = axios.interceptors.request.use(async config => {
      if (targetsApi(config)) {
        const token = await getToken({ skipCache: Boolean(config.refreshSession) });
        if (token) config.headers.Authorization = `Bearer ${token}`;
      }
      return config;
    });
    const recovery = axios.interceptors.response.use(undefined, async error => {
      const config = error.config;
      if (!config || !targetsApi(config) || config.retried || config.signal?.aborted) throw error;
      const status = error.response?.status;
      const path = new URL(config.url, window.location.origin).pathname;
      const admin = path.startsWith('/api/admin/');
      const refresh = !admin && status === 401;
      const replayable = config.method === 'get' || path === '/api/consumers' ||
        path === '/api/voice/transcribe' || path === '/api/stripe/create-payment-intent' || /^\/api\/orders\/\d+\/(cancel|confirm)$/.test(path) ||
        (path === '/api/conversation/message' && config.data && JSON.parse(config.data).requestId);
      if (!refresh && !(replayable && (!status || [502,503,504].includes(status)))) throw error;
      await new Promise(resolve => setTimeout(resolve, 350));
      return axios.request({ ...config, retried: true, refreshSession: refresh });
    });
    return () => {
      axios.interceptors.request.eject(interceptor);
      axios.interceptors.response.eject(recovery);
    };
  }, [getToken, isSignedIn]);

  const [selectedConsumer, setSelectedConsumer] = useState(null);
  const [sessionId, setSessionId] = useState(null);
  const [consumers, setConsumers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [profileUnavailable, setProfileUnavailable] = useState(false);
  const [adminUnlocked, setAdminUnlocked] = useState(() => localStorage.getItem('adminUnlocked') === 'true');
  const [showLoginModal, setShowLoginModal] = useState(false);
  const startingSession = useRef(false);
  const sessionKey = `pharmacy-chat:${user?.id || user?.primaryEmailAddress?.emailAddress}`;
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Redirect to landing if not signed in (except on landing page)
  useEffect(() => {
    if (isLoaded && !isSignedIn && location.pathname !== '/') {
      navigate('/');
    }
  }, [isLoaded, isSignedIn, location.pathname, navigate]);

  // Only load consumers when signed in and not on landing page
  useEffect(() => {
    if (isLoaded && isSignedIn && location.pathname !== '/') {
      loadConsumers();
    }
  }, [isLoaded, isSignedIn, location.pathname]);

  useEffect(() => {
    if (isLoaded && !isSignedIn) {
      localStorage.removeItem('adminPassword');
      localStorage.removeItem('adminUnlocked');
      setAdminUnlocked(false);
      setSelectedConsumer(null);
      setSessionId(null);
      setConsumers([]);
    }
  }, [isLoaded, isSignedIn]);

  // Handle browser back button when on admin page
  useEffect(() => {
    const handlePopState = () => {
      if (location.pathname !== '/admin') {
        setShowLoginModal(false);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [location]);

  const loadConsumers = async () => {
    setLoading(true);
    setProfileUnavailable(false);
    try {
      const response = await axios.get(`${API_BASE_URL}/api/consumers`);
      setConsumers(response.data);

      // Auto-match or create consumer based on Clerk email
      if (user?.primaryEmailAddress?.emailAddress) {
        let matchedConsumer = response.data.find(
          c => c.email?.toLowerCase() === user.primaryEmailAddress.emailAddress.toLowerCase()
        );

        // If no consumer exists with this email, create one
        if (!matchedConsumer) {
          console.log('Creating new consumer for Clerk user:', user.primaryEmailAddress.emailAddress);
          matchedConsumer = await createConsumerFromClerkUser();
          
          // Reload consumers to get the new one
          if (matchedConsumer) {
            const updatedResponse = await axios.get(`${API_BASE_URL}/api/consumers`);
            setConsumers(updatedResponse.data);
          }
        }

        // Auto-select the matched consumer
        if (matchedConsumer) {
          setSelectedConsumer(matchedConsumer);
          if (location.pathname === '/chat') {
            const saved = sessionStorage.getItem(sessionKey);
            if (saved && saved !== sessionId) {
              try {
                await axios.get(`${API_BASE_URL}/api/conversation/${saved}/history`);
                setSessionId(saved);
              } catch (error) {
                if (error.response?.status !== 404) throw error;
                sessionStorage.removeItem(sessionKey);
              }
            }
          }
          console.log('Auto-selected consumer:', matchedConsumer);
        }
      }

      setLoading(false);
    } catch (error) {
      console.error('Error loading consumers:', error);
      setProfileUnavailable(true);
      setLoading(false);
    }
  };

  const createConsumerFromClerkUser = async () => {
    if (!user?.primaryEmailAddress?.emailAddress) return null;

    try {
      const response = await axios.post(`${API_BASE_URL}/api/consumers`, {
        name: user.fullName || user.firstName || 'User',
        email: user.primaryEmailAddress.emailAddress,
        phone: user.primaryPhoneNumber?.phoneNumber || null
      });
      console.log('Created new consumer:', response.data);
      return response.data;
    } catch (error) {
      console.error('Error creating consumer:', error);
      throw error;
    }
  };

  const handleConsumerSelect = async (consumer) => {
    if (startingSession.current) return;
    startingSession.current = true;
    setSelectedConsumer(consumer);

    try {
      const response = await axios.post(`${API_BASE_URL}/api/conversation/start`, {
        consumerId: consumer.id
      });
      sessionStorage.setItem(sessionKey, response.data.sessionId);
      setSessionId(response.data.sessionId);
      navigate('/chat');
    } catch (error) {
      console.error('Error starting session:', error);
    } finally {
      startingSession.current = false;
    }
  };

  const handleLogout = () => {
    setSelectedConsumer(null);
    setSessionId(null);
    navigate('/app');
  };

  const handleAdminClick = () => {
    if (!adminUnlocked) {
      setShowLoginModal(true);
    } else {
      navigate('/admin');
    }
  };

  const handlePasswordSubmit = async (password) => {
    await axios.get(`${API_BASE_URL}/api/admin/inventory`, { headers: { 'x-admin-password': password } });
    localStorage.setItem('adminPassword', password);
    localStorage.setItem('adminUnlocked', 'true');
    setAdminUnlocked(true);
    setShowLoginModal(false);
    navigate('/admin');
  };

  const handleModalClose = () => {
    setShowLoginModal(false);
  };

  const handleLockAdmin = () => {
    localStorage.removeItem('adminPassword');
    localStorage.removeItem('adminUnlocked');
    setAdminUnlocked(false);
    navigate('/app');
  };

  // Show landing page at root
  if (location.pathname === '/') {
    return <GetStarted />;
  }

  // Show loading while Clerk is initializing
  if (!isLoaded || !isSignedIn || loading) {
    return (
      <div className="loading-container">
        <div className="loading-spinner"></div>
        <p>Loading Mediflow AI System...</p>
      </div>
    );
  }

  const currentPath = location.pathname;
  if (profileUnavailable && !selectedConsumer && ['/app','/chat'].includes(currentPath)) {
    return <div className="loading-container"><button onClick={loadConsumers}>Reconnect to your pharmacy profile</button></div>;
  }

  // Check if we're on a payment-related page
  const isPaymentPage = currentPath.startsWith('/payment');

  return (
    <div className="app">
      {/* Admin Login Modal */}
      {showLoginModal && (
        <AdminLoginModal
          onSubmit={handlePasswordSubmit}
          onClose={handleModalClose}
        />
      )}

      {/* Header - Hide on payment pages for cleaner look */}
      {!isPaymentPage && (
        <header className="app-header">
          <div className="header-content">
            <div className="header-left">
              <h1 className="app-title">
                <span className="icon"><img src="/jg.png" alt="Mediflow AI" /></span>
                Mediflow AI
              </h1>
              <p className="app-subtitle">
                Autonomous Intelligent Pharmacy System
              </p>
            </div>

            {/* Menu Button */}
<button 
  className="menu-toggle"
  onClick={() => setSidebarOpen(true)}
>
  ☰
</button>

            {selectedConsumer && (currentPath === '/app' || currentPath === '/chat') && (
              <div className="user-info">
                <span className="user-name">{selectedConsumer.name}</span>
                
              </div>
            )}
          </div>
        </header>
      )}
{/* Sidebar Overlay */}
<div 
  className={`sidebar-overlay ${sidebarOpen ? 'show' : ''}`} 
  onClick={() => setSidebarOpen(false)}
></div>

{/* Sidebar */}
<div className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
  <div className="sidebar-header">
    <h3>Menu</h3>
    <button onClick={() => setSidebarOpen(false)}>✕</button>
  </div>

  {isSignedIn && (
    <div className="sidebar-user">
      <p>{user?.primaryEmailAddress?.emailAddress}</p>
      <UserButton afterSignOutUrl="/" />
    </div>
  )}

  <button
    className="sidebar-btn"
    onClick={() => {
      navigate('/app');
      setSidebarOpen(false);
    }}
  >
    💬 Chat
  </button>

  <button
    className="sidebar-btn"
    onClick={() => {
      handleAdminClick();
      setSidebarOpen(false);
    }}
  >
    🛠 Admin {adminUnlocked ? '🔓' : '🔒'}
  </button>

  {/*  Inventory below Admin (show only if admin unlocked) */}
        {adminUnlocked && (
          <button
            className="sidebar-btn"
            onClick={() => {
              navigate('/inventory');
              setSidebarOpen(false);
            }}
          >
            📦 Inventory
          </button>
        )}

  {adminUnlocked && location.pathname === '/admin' && (
    <button
      className="sidebar-btn"
      onClick={() => {
        handleLockAdmin();
        setSidebarOpen(false);
      }}
    >
      🔒 Lock Admin
    </button>
  )}

  

  <button
    className="sidebar-btn signout"
    onClick={() => {
      localStorage.removeItem('adminPassword');
      localStorage.removeItem('adminUnlocked');
      sessionStorage.removeItem(sessionKey);
      signOut({ redirectUrl: "/" });
    }}
  >
    🚪 Sign Out
  </button>
</div>
      <main className={`app-main ${isPaymentPage ? 'payment-page-main' : ''}`}>
        <Routes>
          <Route
            path="/app"
            element={
              <ConsumerSelector
                consumers={consumers}
                onSelect={handleConsumerSelect}
                clerkUser={user}
                selectedConsumer={selectedConsumer}
              />
            }
          />

          <Route
            path="/chat"
            element={
              selectedConsumer && sessionId ? (
                <ChatInterface
                  consumer={selectedConsumer}
                  sessionId={sessionId}
                  apiBaseUrl={API_BASE_URL}
                  clerkUser={user}
                />
              ) : (
                <ConsumerSelector
                  consumers={consumers}
                  onSelect={handleConsumerSelect}
                  clerkUser={user}
                  selectedConsumer={selectedConsumer}
                />
              )
            }
          />

          <Route
            path="/admin"
            element={adminUnlocked ? <AdminDashboard apiBaseUrl={API_BASE_URL} /> : <Navigate to="/app" replace />}
          />

          <Route path="/inventory" element={adminUnlocked ? <InventoryPage apiBaseUrl={API_BASE_URL} /> : <Navigate to="/app" replace />} />

          {/* NEW: Payment Routes */}
          <Route
            path="/payment/:orderId"
            element={<PaymentPage />}
          />

          <Route
            path="/payment/success/:orderId"
            element={<PaymentSuccess />}
          />

          <Route
            path="/payment/cancelled"
            element={<PaymentCancelled />}
          />
        </Routes>
      </main>

      {/* Footer - Hide on payment pages */}
      {!isPaymentPage && (
        <footer className="app-footer">
          <p>
            Agentic AI Pharmacy System • Multi-Agent Architecture • Production Ready
          </p>
        </footer>
      )}
    </div>
  );
}

export default App;

















