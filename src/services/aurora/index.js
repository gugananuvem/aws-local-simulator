'use strict';

/**
 * Aurora Service - Ponto de entrada
 * Simula Amazon Aurora (MySQL/PostgreSQL-compatible) via Data API e RDS Management API.
 * Porta padrão: 4510
 */

const path = require('path');
const AuroraServer = require('./server');
const { DbEngine } = require('./db-engine');
const { ClusterManager } = require('./cluster-manager');
const { DataApiHandler } = require('./data-api');
const { RdsApiHandler } = require('./rds-api');
const { RoutineService } = require('./routines');
const { PgServer } = require('./pg-server');
const LocalStore = require('../../utils/local-store');
const { getInternalHost } = require('../../gateway/internal-host');

class AuroraService {
  constructor(config) {
    this.config = config;
    this.name = 'aurora';
    this.port = config?.ports?.aurora || 4510;
    this.pgPort = config?.ports?.['aurora-pg'] ?? 5432;
    this.server = null;
    this.pgServer = null;
    this.dbEngine = null;
    this.clusterManager = null;
    this.routineService = null;
    this.dataApiHandler = null;
    this.rdsApiHandler = null;
    this.isRunning = false;

    // Dependencies injected later via injectDependencies()
    this.kmsService = null;
    this.secretManagerService = null;
    this.cloudTrailService = null;
    this.cloudWatchService = null;
  }

  async initialize() {
    const logger = require('../../utils/logger');
    logger.debug(`Inicializando Aurora Service na porta ${this.port}...`);

    // Data directory for SQLite files
    const dataDir = path.join(this.config.dataDir || './data', 'aurora');

    // Create LocalStore for JSON persistence
    const store = new LocalStore(dataDir);

    // 1. Create core components
    this.dbEngine = new DbEngine(dataDir);
    this.clusterManager = new ClusterManager(dataDir, store);
    this.clusterManager.initialize();
    this.routineService = new RoutineService(this.dbEngine);

    // 2. Create handlers with dependencies
    this.dataApiHandler = new DataApiHandler(this.dbEngine, null, this.clusterManager, logger);
    this.dataApiHandler.routineService = this.routineService;
    this.rdsApiHandler = new RdsApiHandler(this.clusterManager, this.dbEngine, logger);

    // 3. Create server and wire handlers
    this.server = new AuroraServer(this.port, this.config);
    this.server.dataApiHandler = this.dataApiHandler;
    this.server.rdsApiHandler = this.rdsApiHandler;
    this.server.clusterManager = this.clusterManager;
    this.server.dbEngine = this.dbEngine;
    this.server.routineService = this.routineService;
    await this.server.initialize();

    // 4. PostgreSQL wire-protocol server (for DBeaver/psql/JDBC)
    this.pgServer = new PgServer({
      port: this.pgPort,
      host: getInternalHost(),
      dbEngine: this.dbEngine,
      clusterManager: this.clusterManager,
      logger
    });

    logger.debug('Aurora Service inicializado');
  }

  injectDependencies(server) {
    const kms = server.getService('kms');
    if (kms?.simulator) {
      this.kmsService = kms.simulator;
      if (this.rdsApiHandler) this.rdsApiHandler.kmsService = this.kmsService;
    }

    const secretManager = server.getService('secret-manager');
    if (secretManager?.simulator) {
      this.secretManagerService = secretManager.simulator;
      if (this.dataApiHandler) this.dataApiHandler.secretManagerService = this.secretManagerService;
    }

    const cloudTrail = server.getService('cloudtrail');
    if (cloudTrail?.simulator) {
      this.cloudTrailService = cloudTrail.simulator;
      if (this.rdsApiHandler) this.rdsApiHandler.cloudTrailService = this.cloudTrailService;
      if (this.dataApiHandler) this.dataApiHandler.cloudTrailService = this.cloudTrailService;
    }

    const cloudWatch = server.getService('cloudwatch');
    if (cloudWatch?.simulator) {
      this.cloudWatchService = cloudWatch.simulator;
      if (this.dataApiHandler) this.dataApiHandler.cloudWatchService = this.cloudWatchService;
    }
  }

  async start() {
    if (this.isRunning) return;
    await this.server.start();
    try {
      await this.pgServer.start();
    } catch (error) {
      await this.server.stop();
      throw error;
    }
    this.isRunning = true;
  }

  async stop() {
    if (!this.isRunning) {
      if (this.pgServer) await this.pgServer.stop();
      if (this.server) await this.server.stop();
      this.isRunning = false;
      return;
    }
    if (this.pgServer) await this.pgServer.stop();
    await this.server.stop();
    // Close SQLite connections AFTER servers stop to ensure all connections are terminated
    if (this.dbEngine) {
      this.dbEngine.close();
    }
    if (this.clusterManager) {
      this.clusterManager.close();
    }
    this.isRunning = false;
  }

  async reset() {
    // Reset cluster metadata first (clears rows but keeps metaDb open)
    if (this.clusterManager) {
      this.clusterManager.reset();
      // Also clear the JSON persistence file
      const dataDir = path.join(this.config.dataDir || './data', 'aurora');
      const store = new LocalStore(dataDir);
      store.delete('__aurora__');
    }
    // Close all user database connections and delete their files
    if (this.dbEngine) {
      this.dbEngine.close();
      // Remove only databases managed by DbEngine (not metadata.db)
      const fs = require('fs');
      const dataDir = this.dbEngine.dataDir;
      if (fs.existsSync(dataDir)) {
        const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.db') && f !== 'metadata.db');
        for (const file of files) {
          fs.unlinkSync(path.join(dataDir, file));
        }
      }
    }
  }

  getStatus() {
    return {
      running: this.isRunning,
      port: this.port,
      pgPort: this.pgPort,
      endpoint: `http://localhost:${this.port}`,
      pgEndpoint: `postgresql://localhost:${this.pgPort}`,
      clusters: this.clusterManager?.listClusters?.()?.length || 0,
      databases: this.dbEngine?.listDatabases?.()?.length || 0,
      activeTransactions: this.dataApiHandler?.transactions?.size || 0,
      pg: this.pgServer?.getStatus?.() || { running: false, port: this.pgPort }
    };
  }

  getSimulator() {
    return {
      dataApiHandler: this.dataApiHandler,
      rdsApiHandler: this.rdsApiHandler,
      clusterManager: this.clusterManager,
      dbEngine: this.dbEngine,
      routineService: this.routineService,
      pgServer: this.pgServer
    };
  }

  getServer() {
    return this.server;
  }
}

module.exports = { AuroraService };
