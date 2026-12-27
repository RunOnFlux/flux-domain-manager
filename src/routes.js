const apicache = require('apicache');
const apiService = require('./services/api');
const { PROBE_PATH } = require('./services/domain/groupReach');

const cache = apicache.middleware;

module.exports = (app) => {
  // GET methods
  app.get('/listrecordsdb', cache('5 minutes'), (req, res) => {
    apiService.getAllRecordsDBAPI(req, res);
  });
  app.get('/listrecords', cache('5 minutes'), (req, res) => {
    apiService.listDNSRecordsAPI(req, res);
  });
  app.get('/.well-known/pki-validation/:id?', cache('5 minutes'), (req, res) => {
    apiService.pkiValidation(req, res);
  });
  app.get(PROBE_PATH, (req, res) => {
    apiService.domainCheck(req, res);
  });
  app.get('/appips/:appname?', cache('20 seconds'), (req, res) => {
    apiService.getAppIpsAPI(req, res);
  });
};
