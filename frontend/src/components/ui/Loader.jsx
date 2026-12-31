import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { DEFAULT_LOADING_GIF, getLoadingGifUrl, refreshLoadingGifUrl } from '../../services/loadingGif';

const Loader = ({ message = 'Loading...', size = 'md' }) => {
    const sizeClasses = {
        sm: 'w-28 h-28 sm:w-32 sm:h-32',
        md: 'w-32 h-32 sm:w-40 sm:h-40',
        lg: 'w-40 h-40 sm:w-44 sm:h-44',
        xl: 'w-44 h-44 sm:w-48 sm:h-48'
    };

    const [src, setSrc] = useState(getLoadingGifUrl());
    const [imgError, setImgError] = useState(false);

    useEffect(() => {
        let mounted = true;
        const sync = () => {
            refreshLoadingGifUrl().then(url => {
                if (mounted) {
                    setImgError(false);
                    setSrc(url);
                }
            });
        };
        sync();
        const onUpdated = () => sync();
        window.addEventListener('loading-gif-updated', onUpdated);
        return () => {
            mounted = false;
            window.removeEventListener('loading-gif-updated', onUpdated);
        };
    }, []);

    const hasCustomGif = Boolean(src && src !== DEFAULT_LOADING_GIF && !imgError);

    return (
        <div role="status" aria-label={message || 'Loading'} className="flex flex-col items-center justify-center p-8 min-h-[60vh] w-full h-full flex-1">
            {hasCustomGif ? (
                <motion.div
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="relative"
                >
                    <img
                        src={src}
                        alt="Loading..."
                        decoding="sync"
                        className={`${sizeClasses[size] || sizeClasses.md} object-contain`}
                        style={{ imageRendering: 'auto' }}
                        onError={() => setImgError(true)}
                    />
                </motion.div>
            ) : (
                <motion.div
                    initial={{ opacity: 0, scale: 0.92 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="flex flex-col items-center gap-4"
                >
                    <div className="relative flex items-center justify-center">
                        <div className="absolute inset-0 rounded-full bg-primary/15 blur-xl animate-pulse" />
                        <div className="h-24 w-24 sm:h-28 sm:w-28 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
                        <img
                            src="/logo.png"
                            alt="LMS Adeeb Tech Hub"
                            className="absolute h-16 w-16 sm:h-20 sm:w-20 rounded-full object-contain bg-white dark:bg-slate-900 p-1 shadow-sm"
                        />
                    </div>
                    <div className="h-1.5 w-36 overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
                        <motion.div
                            className="h-full w-1/2 rounded-full bg-gradient-to-r from-primary to-amber-400"
                            animate={{ x: ['-100%', '200%'] }}
                            transition={{ duration: 1.2, repeat: Infinity, ease: 'easeInOut' }}
                        />
                    </div>
                    {message && (
                        <p className="text-xs font-bold uppercase tracking-widest text-gray-500 dark:text-gray-400">
                            {message}
                        </p>
                    )}
                </motion.div>
            )}
        </div>
    );
};

export const FullScreenLoader = ({ message = 'Loading Data...' }) => {
    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-white/80 dark:bg-[#0f1117]/80 backdrop-blur-sm">
            <Loader message={message} size="lg" />
        </div>
    );
};

export const ButtonLoader = ({ isLoading, icon, children, className = "w-5 h-5", white = true }) => {
    if (!isLoading) return (
        <>
            {icon && <span className="inline-block mr-2">{icon}</span>}
            {children}
        </>
    );
    
    return (
        <div className="flex items-center justify-center gap-2">
            <svg 
                className={`animate-spin ${className} text-current inline-block transition-all`} 
                xmlns="http://www.w3.org/2000/svg" 
                fill="none" 
                viewBox="0 0 24 24"
            >
                <circle 
                    className="opacity-25" 
                    cx="12" 
                    cy="12" 
                    r="10" 
                    stroke="currentColor" 
                    strokeWidth="4"
                />
                <path 
                    className="opacity-75" 
                    fill="currentColor" 
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                />
            </svg>
            {children && <span className="opacity-70">{children}</span>}
        </div>
    );
};

export default Loader;


